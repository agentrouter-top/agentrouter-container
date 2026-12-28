import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol'
import { parseCliArgs } from '../src/cli.ts'
import { AgentBridgeClient } from '../src/client.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import {
  StoreExecutorHeartbeatReporter,
  buildExecutorHeartbeatPayload,
  detectHostOs,
  resolveStoreHeartbeatConfig,
  sanitizeExecutorNodeId,
  sanitizeHeartbeatMeta,
} from '../src/store-heartbeat.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from '../src/tools.ts'
import { AgentWatchDaemon, redactSecrets, type WatchConfig } from '../src/watch.ts'

const CONTRACT_ALLOWED_KEYS = new Set([
  'nodeId',
  'appId',
  'executorKind',
  'displayName',
  'hostOs',
  'runner',
  'profileRecipe',
  'profileVersion',
  'mcpToolCount',
  'maxConcurrency',
  'activeJobs',
  'queuedJobs',
  'lastLatencyMs',
  'lastError',
  'meta',
])

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(stepMs)
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

const tempDirs: string[] = []
const servers: InMemoryContainerServer[] = []

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!
    await srv.stop()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('StoreExecutorHeartbeatReporter', () => {
  it('matches BRIDGE_MCP_TOOL_COUNT to actual createBridgeTools length', () => {
    const client = new AgentBridgeClient({
      baseUrl: 'http://127.0.0.1:9999',
      token: 'ar_brg_test_token',
      agentId: 'test-agent',
    })
    const tools = createBridgeTools({
      client,
      heartbeats: new HeartbeatManager(client),
      workDir: os.tmpdir(),
    })
    expect(tools.length).toBe(BRIDGE_MCP_TOOL_COUNT)
    expect(BRIDGE_MCP_TOOL_COUNT).toBeGreaterThanOrEqual(59)
  })

  it('detects host OS names cleanly across Windows, macOS, and Linux', () => {
    expect(
      detectHostOs({
        platform: 'win32',
        release: '10.0.22621',
        version: 'Windows 11 Home China',
      }),
    ).toBe('Windows 11')
    expect(
      detectHostOs({
        platform: 'win32',
        release: '10.0.19045',
        version: 'Windows 10 Pro',
      }),
    ).toBe('Windows 10')
    expect(detectHostOs({ platform: 'darwin', release: '24.3.0', version: '' })).toBe('macOS 15')
    expect(detectHostOs({ platform: 'linux', release: '6.8.0', version: '' })).toBe('Linux')
  })

  it('sanitizes nodeId to match the strict Store regex', () => {
    expect(sanitizeExecutorNodeId('win-ws-bid-01')).toBe('win-ws-bid-01')
    expect(sanitizeExecutorNodeId('  ___My Host / #1!  ')).toBe('My-Host-1-')
    expect(sanitizeExecutorNodeId('---')).toBe('local-executor')
    expect(sanitizeExecutorNodeId(undefined, 'DESKTOP-3O1PH08')).toBe('DESKTOP-3O1PH08')
  })

  it('sends exact contract payload and Authorization Bearer header', async () => {
    const captured: Array<{
      url: string
      method: string
      headers: Record<string, string>
      body: Record<string, unknown>
    }> = []
    const logs: Array<{ level: string; event: string; fields: Record<string, unknown> }> = []

    const fakeFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers)
      captured.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: Object.fromEntries(headers.entries()),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      })
      return new Response(JSON.stringify({ node: { status: 'online' }, capacity: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const token = 'art_test_secret_token_do_not_leak_999'
    const reporter = new StoreExecutorHeartbeatReporter({
      config: {
        apiUrl: 'https://api-dev.agentrouter.page/',
        projectId: 'pj-doc-studio-bid-dev',
        telemetryToken: token,
        appId: 'ad-5sg5vnk2pl',
        nodeId: 'win-owner-dev-01',
        displayName: 'Owner Windows Workstation',
      },
      hostOs: 'Windows 11',
      fetchImpl: fakeFetch,
      getSnapshot: () => ({
        runner: 'agy',
        profileRecipe: 'bid-studio',
        profileVersion: '1.2.0',
        mcpToolCount: BRIDGE_MCP_TOOL_COUNT,
        maxConcurrency: 4,
        activeJobs: 1,
        queuedJobs: 2,
        lastLatencyMs: 38,
        lastError: null,
        meta: {
          bridgeVersion: '0.1.0',
          mode: 'dual',
          secretToken: token,
        },
      }),
      onLog: (level, event, fields) => logs.push({ level, event, fields }),
    })

    const ok = await reporter.sendNow('startup')
    expect(ok).toBe(true)
    expect(captured).toHaveLength(1)

    const req = captured[0]!
    expect(req.method).toBe('POST')
    expect(req.url).toBe(
      'https://api-dev.agentrouter.page/api/agentrouter/v1/projects/pj-doc-studio-bid-dev/executors/heartbeat',
    )
    expect(req.headers.authorization).toBe(`Bearer ${token}`)
    expect(req.headers['content-type']).toBe('application/json')

    // Strict object key check: zero unknown keys allowed
    for (const key of Object.keys(req.body)) {
      expect(CONTRACT_ALLOWED_KEYS.has(key)).toBe(true)
    }

    expect(req.body).toEqual({
      nodeId: 'win-owner-dev-01',
      appId: 'ad-5sg5vnk2pl',
      executorKind: 'local_device',
      displayName: 'Owner Windows Workstation',
      hostOs: 'Windows 11',
      runner: 'agy',
      profileRecipe: 'bid-studio',
      profileVersion: '1.2.0',
      mcpToolCount: BRIDGE_MCP_TOOL_COUNT,
      maxConcurrency: 4,
      activeJobs: 1,
      queuedJobs: 2,
      lastLatencyMs: 38,
      lastError: null,
      meta: {
        bridgeVersion: '0.1.0',
        mode: 'dual',
        secretToken: '[redacted]',
      },
    })

    expect(logs).toHaveLength(1)
    expect(logs[0]!.event).toBe('store_heartbeat_ok')
    expect(logs[0]!.fields.status).toBe(200)
    expect(JSON.stringify(logs)).not.toContain(token)
  })

  it('scrubs secrets and enforces bounds in lastError and meta', () => {
    const token = 'art_live_supersecret_abc123'
    const payload = buildExecutorHeartbeatPayload({
      config: {
        apiUrl: 'https://api-dev.agentrouter.page',
        projectId: 'pj-doc-studio-bid-dev',
        telemetryToken: token,
      },
      defaultNodeId: 'win-01',
      defaultDisplayName: 'Win Host',
      hostOs: 'Windows 11',
      snapshot: {
        runner: 'agy',
        maxConcurrency: 999,
        activeJobs: -5,
        queuedJobs: 3,
        lastError: `Failed auth Bearer ${token} on https://alice:secretpass@example.com with ar_brg_xyz987\nnext`,
        meta: {
          apiKey: 'should-redact',
          nested: { note: `token=${token}` },
        },
      },
      secretsToRedact: ['ar_brg_xyz987'],
    })

    expect(payload.appId).toBeUndefined()
    expect(payload.maxConcurrency).toBe(64)
    expect(payload.activeJobs).toBe(0)
    expect(payload.lastError).not.toContain(token)
    expect(payload.lastError).not.toContain('secretpass')
    expect(payload.lastError).not.toContain('ar_brg_xyz987')
    expect(payload.lastError).toContain('[REDACTED]')
    expect(payload.meta.apiKey).toBe('[redacted]')
    expect(JSON.stringify(payload.meta)).not.toContain(token)

    // Oversized meta safely trims under 4096 bytes
    const hugeMeta: Record<string, unknown> = {}
    for (let i = 0; i < 60; i += 1) {
      hugeMeta[`k${i}`] = 'x'.repeat(200)
    }
    const trimmedMeta = sanitizeHeartbeatMeta(hugeMeta)
    expect(Buffer.byteLength(JSON.stringify(trimmedMeta), 'utf8')).toBeLessThanOrEqual(4096)
  })

  it('fails open on HTTP 500 and network errors without throwing or leaking tokens', async () => {
    const token = 'art_secret_failopen_test_123'
    const logs: Array<{ level: string; event: string; fields: Record<string, unknown> }> = []
    let attempt = 0

    const flakyFetch: typeof fetch = async () => {
      attempt += 1
      if (attempt === 1) {
        return new Response(
          JSON.stringify({
            error: 'TEMPORARILY_UNAVAILABLE',
            error_description: `db error with Bearer ${token}`,
          }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        )
      }
      throw new TypeError(`fetch failed for ${token}`)
    }

    const reporter = new StoreExecutorHeartbeatReporter({
      config: {
        apiUrl: 'https://api-dev.agentrouter.page',
        projectId: 'pj-doc-studio-bid-dev',
        telemetryToken: token,
      },
      fetchImpl: flakyFetch,
      getSnapshot: () => ({
        runner: 'agy',
        maxConcurrency: 4,
        activeJobs: 0,
        queuedJobs: 0,
      }),
      onLog: (level, event, fields) => logs.push({ level, event, fields }),
    })

    expect(await reporter.sendNow('test_500')).toBe(false)
    expect(await reporter.sendNow('test_net')).toBe(false)

    expect(logs[0]?.event).toBe('store_heartbeat_failed')
    expect(logs[0]?.fields.status).toBe(500)
    expect(logs[1]?.event).toBe('store_heartbeat_error')
    expect(JSON.stringify(logs)).not.toContain(token)
  })

  it('stops periodic reporting when Store returns 409 PROJECT_ARCHIVED', async () => {
    let calls = 0
    const archivedFetch: typeof fetch = async () => {
      calls += 1
      return new Response(
        JSON.stringify({ error: 'PROJECT_ARCHIVED', error_description: 'Project is archived' }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const reporter = new StoreExecutorHeartbeatReporter({
      config: {
        apiUrl: 'https://api-dev.agentrouter.page',
        projectId: 'pj-archived-dev',
        telemetryToken: 'art_archived_test',
        intervalMs: 60,
        jitterMs: 0,
      },
      fetchImpl: archivedFetch,
      getSnapshot: () => ({
        runner: 'agy',
        maxConcurrency: 2,
        activeJobs: 0,
        queuedJobs: 0,
      }),
    })

    reporter.start()
    await waitForCondition(() => calls === 1)
    await sleep(160)
    expect(calls).toBe(1)
    expect(reporter.isRunning()).toBe(false)
    reporter.stop()
  })

  it('resolves disabled no-op when env unset and reports missing keys on partial config', () => {
    expect(resolveStoreHeartbeatConfig({})).toEqual({ config: null, missing: [] })

    const partial = resolveStoreHeartbeatConfig({
      apiUrl: 'https://api-dev.agentrouter.page',
      projectId: 'pj-doc-studio-bid-dev',
    })
    expect(partial.config).toBeNull()
    expect(partial.missing).toEqual(['AR_STORE_TELEMETRY_TOKEN'])

    expect(
      redactSecrets('err art_abc123 AR_STORE_TELEMETRY_TOKEN=art_xyz999', ['art_abc123']),
    ).toBe('err [REDACTED] AR_STORE_TELEMETRY_TOKEN=[REDACTED]')
  })

  it('parses Store heartbeat environment variables and CLI flags in parseCliArgs', () => {
    const fromEnv = parseCliArgs(['watch'], {
      AR_BRIDGE_URL: 'https://container.example.com',
      AR_BRIDGE_TOKEN: 'ar_brg_abc',
      AR_STORE_API_URL: 'https://api-dev.agentrouter.page',
      AR_STORE_PROJECT_ID: 'pj-doc-studio-bid-dev',
      AR_STORE_TELEMETRY_TOKEN: 'art_env_token_123',
      AR_STORE_APP_ID: 'ad-5sg5vnk2pl',
      AR_EXECUTOR_NODE_ID: 'win-node-01',
      AR_EXECUTOR_DISPLAY_NAME: 'Owner PC',
      AR_STORE_HEARTBEAT_INTERVAL_MS: '25000',
    })
    expect(fromEnv.mode).toBe('watch')
    if (fromEnv.mode === 'watch') {
      expect(fromEnv.config.storeApiUrl).toBe('https://api-dev.agentrouter.page')
      expect(fromEnv.config.storeProjectId).toBe('pj-doc-studio-bid-dev')
      expect(fromEnv.config.storeTelemetryToken).toBe('art_env_token_123')
      expect(fromEnv.config.storeAppId).toBe('ad-5sg5vnk2pl')
      expect(fromEnv.config.executorNodeId).toBe('win-node-01')
      expect(fromEnv.config.executorDisplayName).toBe('Owner PC')
      expect(fromEnv.config.storeHeartbeatIntervalMs).toBe(25_000)
    }

    const fromFlags = parseCliArgs(
      [
        'watch',
        '--url',
        'https://container.example.com',
        '--token',
        'ar_brg_abc',
        '--store-api-url',
        'https://api-dev.agentrouter.page',
        '--store-project-id',
        'pj-doc-studio-bid-dev',
        '--store-telemetry-token',
        'art_flag_token_456',
        '--executor-node-id',
        'win-flag-02',
        '--executor-display-name',
        'Flag Host',
      ],
      {},
    )
    expect(fromFlags.mode).toBe('watch')
    if (fromFlags.mode === 'watch') {
      expect(fromFlags.config.storeTelemetryToken).toBe('art_flag_token_456')
      expect(fromFlags.config.executorNodeId).toBe('win-flag-02')
      expect(fromFlags.config.executorDisplayName).toBe('Flag Host')
    }
  })

  it('is a silent disabled no-op in AgentWatchDaemon when Store env vars are unset', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-store-hb-noop-'))
    tempDirs.push(workDir)
    const server = new InMemoryContainerServer({
      bridgeToken: 'ar_brg_noop_test',
      container: BID_DELIVERY_RECIPE_V1,
    })
    servers.push(server)
    const url = await server.start()

    let fetchCalls = 0
    const spyFetch: typeof fetch = async () => {
      fetchCalls += 1
      return new Response('{}', { status: 200 })
    }

    const config: WatchConfig = {
      url,
      token: 'ar_brg_noop_test',
      agentId: 'local-noop-test',
      workDir,
      runner: 'agy',
      mode: 'dual',
      pollIntervalMs: 250,
      leaseTtlSeconds: 60,
      once: true,
      logFile: '',
      maxConcurrentRuns: 2,
      maxConcurrentWorkers: 4,
      runTimeoutMs: 30_000,
      agySkipPermissions: true,
      agyNoServer: true,
      useServer: false,
      useSse: false,
      smartStartupSeed: false,
    }

    const daemon = new AgentWatchDaemon({
      config,
      fetchImpl: spyFetch,
      logToStdout: false,
    })
    await daemon.start()
    expect(fetchCalls).toBe(0)
  })

  it('emits startup, periodic, and activeJobs transition heartbeats from AgentWatchDaemon while failing open on HTTP 500', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-store-hb-live-'))
    tempDirs.push(workDir)
    const server = new InMemoryContainerServer({
      bridgeToken: 'ar_brg_hb_watch_test',
      container: BID_DELIVERY_RECIPE_V1,
    })
    servers.push(server)
    const url = await server.start()

    // Create one customer project so frontdesk dispatches a worker job
    const createRes = await fetch(`${url}/api/container/v1/projects`, {
      method: 'POST',
      headers: {
        'X-Subject': 'sub_hb_test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Heartbeat Transition Test',
        intake: { projectName: 'Heartbeat Transition Test' },
        initialMessage: 'Please draft our technical proposal.',
      }),
    })
    expect(createRes.status).toBe(201)
    const { project } = (await createRes.json()) as { project: { id: string } }

    const received: Array<{ payload: Record<string, unknown>; auth: string | null }> = []
    let failFirst = true
    const storeFetch: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers)
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      received.push({ payload, auth: headers.get('authorization') })
      if (failFirst) {
        failFirst = false
        return new Response(
          JSON.stringify({ error: 'TEMPORARILY_UNAVAILABLE', error_description: 'Simulated 500' }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ node: { status: 'online' }, capacity: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    let releaseWorker!: () => void
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve
    })
    let workerStarted = false
    let workerFinished = false

    const config: WatchConfig = {
      url,
      token: 'ar_brg_hb_watch_test',
      agentId: 'local-antigravity-team',
      workDir,
      runner: 'agy',
      mode: 'dual',
      pollIntervalMs: 80,
      leaseTtlSeconds: 60,
      once: false,
      logFile: '',
      maxConcurrentRuns: 2,
      maxConcurrentWorkers: 4,
      runTimeoutMs: 30_000,
      agySkipPermissions: true,
      agyNoServer: true,
      useServer: false,
      useSse: false,
      smartStartupSeed: false,
      storeApiUrl: 'https://api-dev.agentrouter.page',
      storeProjectId: 'pj-doc-studio-bid-dev',
      storeTelemetryToken: 'art_daemon_transition_test_999',
      executorNodeId: 'win-test-node',
      executorDisplayName: 'Test Windows Host',
      storeHeartbeatIntervalMs: 120,
    }

    const daemon = new AgentWatchDaemon({
      config,
      fetchImpl: storeFetch,
      logToStdout: false,
      runnerExecutor: async (req) => {
        if (req.lane === 'frontdesk') {
          // Write a studio dispatch file so Lane 2 Worker starts cleanly
          await writeFile(
            path.join(req.sandboxDir, '.ar-studio-dispatch.json'),
            JSON.stringify({
              dispatchId: 'dsp_hb_test_1',
              taskType: 'draft',
              summary: 'Draft proposal section',
              requestedAt: new Date().toISOString(),
            }),
            'utf8',
          )
          return {
            exitCode: 0,
            conversationId: 'fd_conv_1',
            durationMs: 10,
            responseText: 'Dispatched to studio.',
          }
        }
        workerStarted = true
        await workerGate
        workerFinished = true
        return {
          exitCode: 0,
          conversationId: 'wk_conv_1',
          durationMs: 25,
          responseText: 'Draft complete.',
        }
      },
    })

    const runPromise = daemon.start()
    try {
      // Wait for worker to start AND heartbeat reporting activeJobs === 1
      await waitForCondition(() => workerStarted, 5_000)
      await waitForCondition(
        () => received.some((r) => r.payload.activeJobs === 1),
        5_000,
      )

      // Release worker and wait for activeJobs to transition back to 0
      releaseWorker()
      await waitForCondition(() => workerFinished, 5_000)
      await waitForCondition(() => {
        const idxBusy = received.findIndex((r) => r.payload.activeJobs === 1)
        return idxBusy >= 0 && received.slice(idxBusy + 1).some((r) => r.payload.activeJobs === 0)
      }, 5_000)

      // Also verify periodic timer continues emitting while idle
      const countAtFinish = received.length
      await waitForCondition(() => received.length > countAtFinish, 3_000)
    } finally {
      await daemon.stop()
      await runPromise
    }

    // Verify startup heartbeat (even though it got HTTP 500, daemon continued cleanly!)
    expect(received.length).toBeGreaterThanOrEqual(4)
    expect(received[0]!.auth).toBe('Bearer art_daemon_transition_test_999')
    expect(received[0]!.payload.nodeId).toBe('win-test-node')
    expect(received[0]!.payload.displayName).toBe('Test Windows Host')
    expect(received[0]!.payload.runner).toBe('agy')
    expect(received[0]!.payload.maxConcurrency).toBe(4)
    expect(received[0]!.payload.mcpToolCount).toBe(BRIDGE_MCP_TOOL_COUNT)
    expect(received[0]!.payload.profileRecipe).toBe(BID_DELIVERY_RECIPE_V1.id)
    expect(received[0]!.payload.profileVersion).toBe(BID_DELIVERY_RECIPE_V1.version)

    // Verify we saw 0 -> 1 -> 0 transition sequence
    const activeSeries = received.map((r) => r.payload.activeJobs)
    const firstBusy = activeSeries.indexOf(1)
    expect(firstBusy).toBeGreaterThanOrEqual(0)
    expect(activeSeries.slice(firstBusy + 1)).toContain(0)

    // Verify project still exists cleanly and watch loop was completely undisturbed by the initial 500
    const checkRes = await fetch(`${url}/api/bridge/v1/projects`, {
      headers: { Authorization: 'Bearer ar_brg_hb_watch_test' },
    })
    expect(checkRes.status).toBe(200)
    const listed = (await checkRes.json()) as { projects: Array<{ id: string }> }
    expect(listed.projects.some((p) => p.id === project.id)).toBe(true)
  })
})
