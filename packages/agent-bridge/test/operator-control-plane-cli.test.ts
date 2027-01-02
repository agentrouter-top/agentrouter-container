// Operator Control Plane v1 CLI, Client & Isolated Operator MCP Tests (RT-15a, RT-15b, R1 P1-1).
import { execFile } from 'node:child_process'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import {
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  OPERATOR_PROTOCOL_VERSION_HEADER,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '../src/client.ts'
import { parseCliArgs } from '../src/cli.ts'
import { redactSecrets } from '../src/edge-filter.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { executeOperatorCli } from '../src/operator-cli.ts'
import { OperatorControlPlaneClient, resolveOperatorClientConfig } from '../src/operator-client.ts'
import { createOperatorMcpServer, createOperatorTools } from '../src/operator-mcp.ts'
import { createBridgeTools } from '../src/tools.ts'

const execFileAsync = promisify(execFile)

const ENVELOPE = {
  schemaVersion: 'v1' as const,
  generatedAt: '2026-12-26T20:00:00.000Z',
  containerId: 'bid-delivery-v1',
  appId: 'bid-delivery-v1',
}

const SAMPLE_AUDIT = {
  seq: 7,
  id: 'aud_0123456789ab',
  actor: 'token:ops-cli',
  actorKind: 'operator_token' as const,
  action: 'credits.grant' as const,
  targetType: 'user' as const,
  targetId: 'usr_alice',
  beforeJson: { balanceCredits: 0 },
  afterJson: { balanceCredits: 500 },
  reason: 'Onboarding pilot grant',
  idempotencyKey: 'k-1',
  createdAt: '2026-12-26T20:00:00.000Z',
}

const SAMPLE_PULSE = {
  ...ENVELOPE,
  user: {
    subject: 'usr_alice',
    username: 'alice',
    displayName: 'Alice',
    isGuest: false,
    isExplicitOperator: false,
    accessGate: {
      mode: 'open' as const,
      allowed: true,
      reason: 'open',
      allowlisted: false,
      hasRedeemedInvite: false,
      inviteCode: null,
      hasRealPaidBalance: false,
      hasFundedBalanceOrSub: true,
    },
    createdAt: '2026-12-01T00:00:00.000Z',
  },
  overrides: {
    maxActiveProjects: 10,
    dailyTokenCapExempt: true,
    autoRelease: true,
    laneQuotaOverride: { reserveCredits: 500 },
    effective: {
      maxActiveProjects: 10,
      maxActiveProjectsSource: 'tenant_operator_override',
      dailyTokenCapExempt: true,
      dailyAccountTokenCap: 0,
      autoRelease: true,
      deliveryReleaseModeDefault: 'auto' as const,
      laneQuotaSource: 'account_override' as const,
    },
    updatedBy: 'token:ops-cli',
    updatedReason: 'Pilot VIP',
    updatedAt: '2026-12-26T19:00:00.000Z',
  },
  billing: {
    billingMode: 'payg' as const,
    activeAccountId: 'bac_p_123',
    activeAccountType: 'personal' as const,
    walletSubject: 'usr_alice',
    balanceCredits: 1200,
    heldCredits: 0,
    currency: 'CNY' as const,
    creditsPerYuan: 100 as const,
    activeSubscription: null,
    laneQuota: {
      enabled: true,
      totalBalanceCredits: 1200,
      targetReserveCredits: 500,
      protectedFloorCredits: 500,
      workerSpendableCredits: 700,
      workerAvailableCredits: 700,
      workerQuotaState: 'available' as const,
      activeWorkerLeases: 0,
      activeLeasedCredits: 0,
      totalWorkerArrearsCredits: 0,
      policySource: 'account_override' as const,
    },
    usageBreakdown: {
      todayUtcDay: '2026-12-26',
      today: {
        frontdesk: { inputTokens: 100, cacheReadTokens: 300, outputTokens: 50, billableTokens: 180, cacheHitRatio: 0.75, chargedCredits: 0, turnCount: 1, reportCount: 1 },
        worker: { inputTokens: 200, cacheReadTokens: 800, outputTokens: 100, billableTokens: 380, cacheHitRatio: 0.8, chargedCredits: 100, turnCount: 1, reportCount: 1 },
        other: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, billableTokens: 0, cacheHitRatio: 0, chargedCredits: 0, turnCount: 0, reportCount: 0 },
        total: { inputTokens: 300, cacheReadTokens: 1100, outputTokens: 150, billableTokens: 560, cacheHitRatio: 0.7857, chargedCredits: 100, turnCount: 2, reportCount: 2 },
      },
      cumulative: {
        frontdesk: { inputTokens: 100, cacheReadTokens: 300, outputTokens: 50, billableTokens: 180, cacheHitRatio: 0.75, chargedCredits: 0, turnCount: 1, reportCount: 1 },
        worker: { inputTokens: 200, cacheReadTokens: 800, outputTokens: 100, billableTokens: 380, cacheHitRatio: 0.8, chargedCredits: 100, turnCount: 1, reportCount: 1 },
        other: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, billableTokens: 0, cacheHitRatio: 0, chargedCredits: 0, turnCount: 0, reportCount: 0 },
        total: { inputTokens: 300, cacheReadTokens: 1100, outputTokens: 150, billableTokens: 560, cacheHitRatio: 0.7857, chargedCredits: 100, turnCount: 2, reportCount: 2 },
      },
    },
  },
  projectQuota: { activeCount: 1, archivedCount: 0, maxActiveProjects: 10, exempt: false },
  projects: [],
  recentGateRejections: { windowHours: 24, totalCount: 0, items: [] },
  signalsAndThreads: { pendingSignalCount: 0, unackedSignals: [], openThreadCount: 0, unreadByPlatformTotal: 0, threads: [] },
  recentDeliverables: [],
}

const SAMPLE_FLEET = {
  ...ENVELOPE,
  runtime: {
    recipe: 'bid-delivery-v1',
    version: '1.0.0',
    authMode: 'local_account' as const,
    executionMode: 'local_bridge' as const,
    deliveryReleaseMode: 'auto' as const,
    aiAccessGateMode: 'open' as const,
    buildHash: 'abcdef0123456789',
    draining: false,
    uptimeSeconds: 3600,
    activeSseConnections: 3,
    dbOk: true,
    storageOk: true,
  },
  activeNow: {
    windowMinutes: 15,
    activeUsersCount: 1,
    activeProjectsCount: 1,
    runningProjectsCount: 0,
    blockedProjectsCount: 0,
    reserveOnlyProjectsCount: 0,
    inFlightFrontdeskTurns: 0,
    activeProjects: [],
  },
  executors: {
    onlineTtlMs: 90_000,
    summary: { online: 1, draining: 0, offline: 0, totalActiveRuns: 1, totalMaxConcurrent: 3 },
    items: [
      {
        executorId: 'watch-1',
        status: 'online' as const,
        reportedStatus: 'online' as const,
        stale: false,
        activeRuns: 1,
        maxConcurrent: 3,
        pid: 12345,
        runner: 'agy',
        bridgeVersion: '0.1.0',
        lastHeartbeatAt: '2026-12-26T19:59:50.000Z',
        heartbeatAgeMs: 10_000,
      },
    ],
  },
  recentErrors: {
    windowMinutes: 60,
    gate429: 2,
    gate403: 0,
    gate402: 0,
    gate503: 0,
    http5xx: 0,
    http5xxScope: 'pod_memory' as const,
    byCode: { RATE_LIMIT_EXCEEDED: 2 },
  },
  signals: {
    pendingCount: 1,
    ackedCount: 0,
    criticalPendingCount: 0,
    highPendingCount: 1,
    openThreadsCount: 1,
    unreadByPlatformTotal: 2,
    oldestPendingSignalAt: '2026-12-26T19:00:00.000Z',
  },
}

describe('Operator Control Plane v1 CLI, Client & Isolated MCP (RT-15a, RT-15b)', () => {
  it('RT-15a: createBridgeTools() registers ZERO operator_* tools', () => {
    const client = new AgentBridgeClient({
      baseUrl: 'http://127.0.0.1:3000',
      token: 'ar_brg_project_agent_only',
      agentId: 'test-agent',
    })
    const heartbeats = new HeartbeatManager(client)
    const bridgeTools = createBridgeTools({ client, heartbeats, workDir: '/tmp/ar-test' })
    const operatorToolNames = bridgeTools.map((t) => t.name).filter((n) => n.startsWith('operator_'))
    expect(operatorToolNames).toEqual([])
    heartbeats.stopAll()
  })

  it('RT-15b: strictly rejects AR_BRIDGE_TOKEN and --token on all operator commands', () => {
    expect(() =>
      resolveOperatorClientConfig(
        {},
        { AR_BRIDGE_URL: 'https://app.example.com', AR_BRIDGE_TOKEN: 'ar_brg_only' },
      ),
    ).toThrow(/AR_BRIDGE_TOKEN is strictly rejected/)

    expect(() =>
      parseCliArgs(['op-pulse', 'usr_1'], {
        AR_BRIDGE_URL: 'https://app.example.com',
        AR_BRIDGE_TOKEN: 'ar_brg_only',
      }),
    ).toThrow(/AR_BRIDGE_TOKEN is strictly rejected/)

    expect(() =>
      parseCliArgs(['op-pulse', 'usr_1', '--token', 'ar_op_tok'], {
        AR_OPERATOR_URL: 'https://app.example.com',
      }),
    ).toThrow(/--operator-token/)

    expect(() =>
      resolveOperatorClientConfig(
        {},
        {
          AR_OPERATOR_URL: 'https://app.example.com',
          AR_OPERATOR_TOKEN: 'same_secret',
          AR_BRIDGE_TOKEN: 'same_secret',
        },
      ),
    ).toThrow(/must not equal AR_BRIDGE_TOKEN/)
  })

  it('parses all operator CLI subcommands, enforces mandatory --reason, supports clear->null & op-project-control alias', () => {
    const env = {
      AR_OPERATOR_URL: 'https://app.example.com',
      AR_OPERATOR_TOKEN: 'ar_op_secret_cli',
      AR_OPERATOR_ACTOR: 'founder-cli',
    }

    // Missing --reason must fail on all mutating subcommands
    expect(() => parseCliArgs(['op-grant', 'usr_1', '--credits', '500'], env)).toThrow(/--reason/)
    expect(() =>
      parseCliArgs(['op-override', 'usr_1', '--max-active-projects', '10'], env),
    ).toThrow(/--reason/)
    expect(() => parseCliArgs(['op-control', 'prj_1', '--release-stale-lease'], env)).toThrow(
      /--reason/,
    )

    const ovParsed = parseCliArgs(
      [
        'op-override',
        'usr_alice',
        '--max-active-projects',
        'clear',
        '--daily-token-cap-exempt',
        'true',
        '--auto-release',
        'clear',
        '--lane-quota-json',
        '{"reserveCredits":500}',
        '--reason',
        'Pilot onboarding',
        '--idempotency-key',
        'k-ov-1',
      ],
      env,
    )
    expect(ovParsed.mode).toBe('op-override')
    if (ovParsed.mode === 'op-override') {
      expect(ovParsed.body.maxActiveProjects).toBeNull()
      expect(ovParsed.body.dailyTokenCapExempt).toBe(true)
      expect(ovParsed.body.autoRelease).toBeNull()
      expect(ovParsed.body.laneQuotaOverride).toEqual({ reserveCredits: 500 })
    }

    // Both op-control and op-project-control alias map cleanly to mode 'op-control'
    const ctrlAlias = parseCliArgs(
      [
        'op-project-control',
        'prj_99',
        '--release-mode',
        'auto',
        '--status',
        'in_progress',
        '--release-stale-lease',
        '--reason',
        'Unstick project',
      ],
      env,
    )
    expect(ctrlAlias.mode).toBe('op-control')
    if (ctrlAlias.mode === 'op-control') {
      expect(ctrlAlias.projectId).toBe('prj_99')
      expect(ctrlAlias.body.releaseStaleLease).toBe(true)
    }

    const mcpParsed = parseCliArgs(['op-mcp'], env)
    expect(mcpParsed.mode).toBe('op-mcp')

    // Digest subcommands (`op-digest`, `digest`, `operator digest`) & `operator op-fleet` dispatch cleanly (never fall through to MCP)
    for (const argv of [
      ['op-digest', '--hours', '12', '--subject', 'alice'],
      ['digest', '--hours', '12', '--subject', 'alice'],
      ['operator', 'digest', '--hours', '12', '--subject', 'alice'],
      ['operator', 'op-digest', '--hours', '12', '--subject', 'alice'],
    ]) {
      const digestParsed = parseCliArgs(argv, env)
      expect(digestParsed.mode).toBe('op-digest')
      if (digestParsed.mode === 'op-digest') {
        expect(digestParsed.query.hours).toBe(12)
        expect(digestParsed.query.subject).toBe('alice')
      }
    }
    expect(parseCliArgs(['operator', 'op-fleet', '--json'], env).mode).toBe('op-fleet')
  })

  it('executes CLI round-trips with exact protocol headers & runs isolated op-mcp JSON-RPC server', async () => {
    const sampleDigest = {
      ...ENVELOPE,
      windowHours: 24,
      since: '2026-12-27T00:00:00.000Z',
      filters: { projectId: null, subject: null, limit: 20, maxMessagesPerProject: 15 },
      summary: {
        windowHours: 24,
        activeProjectCount: 1,
        totalCustomerTurns: 1,
        totalDeliverablesPublished: 0,
        lowRatingCount: 0,
        pendingFeedbackCount: 0,
        projectsWithDocCi: 0,
        projectsInChatFirst: 0,
        externalIngestBatches: 1,
        externalIngestItems: 2,
        meshDeliveriesTotal: 1,
        meshDeliveriesDelivered: 0,
        meshDeliveriesAcked: 1,
        meshDeliveriesFailed: 0,
        spaceFilesInWindow: 1,
        totalRunsInWindow: 1,
        totalBillableTokensInWindow: 12000,
      },
      watchWorkers: {
        online: 1,
        draining: 0,
        cooldown: 0,
        offline: 0,
        stale: 0,
        totalActiveRuns: 0,
        totalMaxConcurrency: 6,
      },
      projects: [],
    }

    const seenRequests: Array<{ url: string; method: string; headers: Record<string, string> }> = []
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      const headers = (init?.headers ?? {}) as Record<string, string>
      seenRequests.push({ url, method, headers })

      if (url.includes('/users/usr_alice/pulse')) {
        return new Response(JSON.stringify(SAMPLE_PULSE), { status: 200 })
      }
      if (url.includes('/fleet/live')) {
        return new Response(JSON.stringify(SAMPLE_FLEET), { status: 200 })
      }
      if (url.includes('/activity/digest')) {
        return new Response(JSON.stringify(sampleDigest), { status: 200 })
      }
      if (url.includes('/audit')) {
        return new Response(
          JSON.stringify({
            ...ENVELOPE,
            items: [SAMPLE_AUDIT],
            pagination: { limit: 50, offset: 0, nextBeforeSeq: null, hasMore: false },
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ ...ENVELOPE, error: { code: 'not_found', message: '404' } }), {
        status: 404,
      })
    }

    const env = {
      AR_OPERATOR_URL: 'https://ops.example.test',
      AR_OPERATOR_TOKEN: 'ar_op_live_tok',
      AR_OPERATOR_ACTOR: 'ops-cli',
    }
    const pulseCmd = parseCliArgs(['op-pulse', 'usr_alice'], env)
    expect(pulseCmd.mode).toBe('op-pulse')
    if (pulseCmd.mode === 'op-pulse') {
      const res = await executeOperatorCli(pulseCmd, { fetchImpl: mockFetch })
      expect(res.output).toContain('[op-pulse] usr_alice')
      expect(res.output).toContain('cache 75.0%')
    }

    const fleetCmd = parseCliArgs(['op-fleet', '--json'], env)
    if (fleetCmd.mode === 'op-fleet') {
      const res = await executeOperatorCli(fleetCmd, { fetchImpl: mockFetch })
      expect(JSON.parse(res.output).executors.items[0].pid).toBe(12345)
    }

    const digestCmd = parseCliArgs(['op-digest', '--hours', '24'], env)
    expect(digestCmd.mode).toBe('op-digest')
    if (digestCmd.mode === 'op-digest') {
      const res = await executeOperatorCli(digestCmd, { fetchImpl: mockFetch })
      expect(res.output).toContain('[op-digest]')
      expect(res.output).toContain('workers=1 online')
    }

    expect(seenRequests[0]?.headers.Authorization).toBe('Bearer ar_op_live_tok')
    expect(seenRequests[0]?.headers['X-Operator-Actor']).toBe('ops-cli')
    expect(seenRequests[0]?.headers[OPERATOR_PROTOCOL_VERSION_HEADER]).toBe(
      OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
    )

    // Isolated op-mcp stdio JSON-RPC test
    const opClient = new OperatorControlPlaneClient({
      baseUrl: 'https://ops.example.test',
      operatorToken: 'ar_op_live_tok',
      actor: 'ops-mcp',
      fetchImpl: mockFetch,
    })
    const opTools = createOperatorTools(opClient)
    expect(opTools.map((t) => t.name).sort()).toEqual([
      'operator_activity_digest',
      'operator_audit_list',
      'operator_control_project',
      'operator_fleet_live',
      'operator_grant_credits',
      'operator_patch_user_overrides',
      'operator_user_pulse',
    ])

    const input = new PassThrough()
    const output = new PassThrough()
    const chunks: string[] = []
    output.on('data', (c) => chunks.push(c.toString('utf8')))

    const mcp = createOperatorMcpServer({ client: opClient, input, output })
    const runPromise = mcp.start()
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'operator_fleet_live', arguments: {} } })}\n`,
    )
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'operator_activity_digest', arguments: { hours: 24 } } })}\n`,
    )
    input.end()
    await runPromise

    const lines = chunks
      .join('')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { id: number; result?: Record<string, unknown> })
    expect(lines.length).toBe(3)
    expect((lines[0]?.result?.tools as Array<{ name: string }>).length).toBe(7)
    expect(lines[1]?.result?.isError).toBe(false)
    expect(lines[2]?.result?.isError).toBe(false)
  })

  it('sends pid, bridgeVersion and X-Executor-Pid on AgentBridgeClient heartbeats', async () => {
    const captured: { body?: Record<string, unknown>; headers: Record<string, string> } = {
      headers: {},
    }
    const client = new AgentBridgeClient({
      baseUrl: 'https://app.example.test',
      token: 'ar_brg_hb',
      agentId: 'watch-1',
      executorId: 'watch-1',
      fetchImpl: async (_input, init) => {
        captured.headers = (init?.headers ?? {}) as Record<string, string>
        captured.body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            executorId: 'watch-1',
            status: 'online',
            activeRuns: 1,
            maxConcurrent: 3,
            pid: captured.body.pid,
            runner: captured.body.runner ?? null,
            bridgeVersion: captured.body.bridgeVersion ?? null,
            lastSeenAt: '2026-12-26T20:00:00.000Z',
          }),
          { status: 200 },
        )
      },
    })
    const hb = await client.sendExecutorHeartbeat({
      executorId: 'watch-1',
      activeRuns: 1,
      maxConcurrent: 3,
      runner: 'agy',
    })
    expect(hb?.pid).toBe(process.pid)
    expect(captured.body?.pid).toBe(process.pid)
    expect(captured.body?.runner).toBe('agy')
    expect(captured.body?.bridgeVersion).toBe('0.1.0')
    expect(captured.headers['X-Executor-Pid']).toBe(String(process.pid))
  })

  it('R1 P1-1: never leaks --token=/--operator-token=/unknown= secrets to stderr and redacts ar_op_*/ar_adm_* tokens', async () => {
    // 1. redactSecrets covers ar_op_*, ar_adm_*, AR_OPERATOR_TOKEN, AR_ADMIN_TOKEN, OPERATOR_TOKEN, ADMIN_TOKEN
    const scrubbed = redactSecrets(
      'err ar_op_secret_111 ar_adm_secret_222 AR_OPERATOR_TOKEN=raw_op_333 AR_ADMIN_TOKEN=raw_adm_444 OPERATOR_TOKEN=raw_op_555 ADMIN_TOKEN=raw_adm_666',
    )
    expect(scrubbed).not.toContain('ar_op_secret_111')
    expect(scrubbed).not.toContain('ar_adm_secret_222')
    expect(scrubbed).not.toContain('raw_op_333')
    expect(scrubbed).not.toContain('raw_adm_444')
    expect(scrubbed).not.toContain('raw_op_555')
    expect(scrubbed).not.toContain('raw_adm_666')

    // 2. Unit parse rejection never echoes secret values
    expect(() =>
      parseCliArgs(['op-pulse', 'usr_dual', '--token=ar_op_flag_leak_canary_777'], {
        AR_OPERATOR_URL: 'https://app.example.test',
      }),
    ).toThrow(/--operator-token/)
    try {
      parseCliArgs(['op-pulse', 'usr_dual', '--unknown-flag=custom_secret_canary_888'], {
        AR_OPERATOR_URL: 'https://app.example.test',
        AR_OPERATOR_TOKEN: 'ar_op_ok',
      })
      throw new Error('should have thrown')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      expect(msg).not.toContain('custom_secret_canary_888')
      expect(msg).toContain('--unknown-flag')
    }

    // 3. Live CLI subprocess test verifying stderr never prints --token=/--operator-token= secrets
    const cliPath = path.resolve(import.meta.dirname, '../src/cli.ts')
    for (const badArgs of [
      ['op-pulse', 'usr_dual', '--token=ar_op_flag_leak_canary_777'],
      ['op-pulse', 'usr_dual', '--operator-token=ar_op_flag_leak_canary_777', '--badflag'],
      ['op-pulse', 'usr_dual', '--operator-token=custom_unprefixed_secret_999', '--badflag'],
    ]) {
      let stdout = ''
      let stderr = ''
      let exitCode = 0
      try {
        const res = await execFileAsync(process.execPath, [cliPath, ...badArgs], {
          env: { PATH: process.env.PATH, AR_OPERATOR_URL: 'https://app.example.test' },
        })
        stdout = res.stdout
        stderr = res.stderr
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string }
        exitCode = typeof e.code === 'number' ? e.code : 1
        stdout = e.stdout ?? ''
        stderr = e.stderr ?? ''
      }
      expect(exitCode).not.toBe(0)
      expect(stdout + stderr).not.toContain('ar_op_flag_leak_canary_777')
      expect(stdout + stderr).not.toContain('custom_unprefixed_secret_999')
    }
  })
})
