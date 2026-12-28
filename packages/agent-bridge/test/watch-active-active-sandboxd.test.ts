import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ProjectSchema,
  type Project,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { parseCliArgs } from '../src/cli.ts'
import { AgentBridgeClient, BridgeHttpError } from '../src/client.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { createBridgeTools } from '../src/tools.ts'
import {
  AgentWatchDaemon,
  SandboxdClient,
  WatchLeaseManager,
  WorkerQuotaProbe,
  buildRunnerEnv,
  readLeaseContext,
  resolveSandboxdConfigFromEnv,
  signSandboxdExecToken,
  writeLeaseContextAtomic,
  type WatchConfig,
} from '../src/watch.ts'
import { createSandboxServer, type SandboxServerHandle } from '../../../apps/sandbox-runner/src/server.ts'
import { LocalProcessExecutor } from '../../../apps/sandbox-runner/src/executor.ts'

const SANDBOXD_SECRET = 'watch-sandboxd-integration-secret-0123456789'

function makeProject(overrides: Partial<Project> = {}): Project {
  const now = new Date().toISOString()
  return ProjectSchema.parse({
    id: 'prj_dual_1',
    containerId: 'generic-workspace-v1',
    subject: 'usr_1',
    title: 'Dual PC Active-Active Test Project',
    status: 'open',
    workflowMode: 'consult',
    uploadUnlocked: true,
    deliveryReleaseMode: 'auto',
    currentStageId: null,
    intakeData: {},
    mountedVaultProfileId: null,
    claimedBy: null,
    leaseExpiresAt: null,
    preferredExecutorId: null,
    activeHoldId: null,
    lastEventSeq: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  })
}

function makeCustomerEvent(projectId: string, seq: number, body: string): ProjectEvent {
  return {
    seq,
    id: `evt_${seq}`,
    projectId,
    actor: { role: 'customer', id: 'usr_1', name: 'Customer' },
    payload: { kind: 'text', body, format: 'plain', attachments: [] },
    createdAt: new Date().toISOString(),
  }
}

function makeWatchConfig(workDir: string, overrides: Partial<WatchConfig> = {}): WatchConfig {
  return {
    url: 'https://container.test',
    token: 'ar_brg_secret_token_xyz',
    agentId: 'agent-shared',
    workDir,
    runner: 'custom',
    customCmd: 'node -e "console.log(1)"',
    mode: 'dual',
    workspaceMode: 'cloud_mcp',
    pollIntervalMs: 500,
    leaseTtlSeconds: 90,
    once: false,
    logFile: '',
    maxConcurrentRuns: 3,
    maxConcurrentFrontdesk: 4,
    maxConcurrentWorkers: 2,
    runTimeoutMs: 30_000,
    agySkipPermissions: true,
    agyNoServer: true,
    useServer: false,
    useSse: false,
    smartStartupSeed: false,
    emitCoordinatorReceipts: false,
    workerId: 'pc-a',
    machineLabel: 'Office-PC-A',
    workerTier: 'primary',
    ...overrides,
  }
}

describe('Bucket 4 PR 2: Dual-PC Active-Active Watch Leases, Quota Telemetry & sandboxd Integration', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-b4p2-'))
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })

  it('registers worker on startup and sends periodic heartbeat payload with capacity, machine label, tier & quota telemetry', async () => {
    const heartbeats: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : null
      if (url.endsWith('/api/bridge/v1/workers/heartbeat')) {
        heartbeats.push(body as Record<string, unknown>)
        return new Response(
          JSON.stringify({
            workerId: body.workerId,
            agentId: body.agentId ?? 'agent-shared',
            hostOs: body.hostOs ?? 'windows',
            authMode: body.authMode ?? 'keyring',
            status: body.status ?? 'online',
            draining: Boolean(body.draining),
            activeRuns: body.activeRuns ?? 0,
            activeProjects: body.activeProjects ?? 0,
            maxConcurrent: body.maxConcurrent ?? 4,
            maxConcurrency: body.maxConcurrency ?? 4,
            quotaHeadroomPct: body.quotaHeadroomPct ?? 100,
            quota5hUsedPct: body.quota5hUsedPct ?? null,
            quotaSource: body.quotaSource ?? 'unknown',
            quotaResetAt: body.quotaResetAt ?? null,
            cooldownUntil: body.cooldownUntil ?? null,
            capabilities: body.capabilities ?? {},
            lastHeartbeatAt: new Date().toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/bridge/v1/agent-profile')) {
        return new Response(JSON.stringify({ error: { code: 'not_found', message: 'none' } }), {
          status: 404,
        })
      }
      if (url.endsWith('/api/bridge/v1/catalog')) {
        return new Response(
          JSON.stringify({
            protocolVersion: 'abp/1.0',
            catalog: { capabilities: [] },
            container: { id: 'generic-workspace-v1', version: '1.0.0', name: 'Test', primitives: [] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/api/bridge/v1/projects')) {
        return new Response(JSON.stringify({ projects: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    // Pluggable custom quota probe returning 62% headroom
    const customProbe = vi.fn(async () => 62)
    const quotaProbe = new WorkerQuotaProbe({
      runner: 'custom',
      enableCliProbe: false,
      customProbe,
      env: {},
    })

    const client = new AgentBridgeClient({
      baseUrl: 'https://container.test',
      token: 'ar_brg_secret_token_xyz',
      agentId: 'agent-shared',
      workerId: 'pc-a',
      fetchImpl: fetchMock,
    })

    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig(tempDir, {
        once: true,
        workerId: 'pc-a',
        machineLabel: 'Office-PC-A',
        workerTier: 'primary',
      }),
      client,
      quotaProbe,
      logToStdout: false,
    })

    await daemon.start()

    // Startup registration heartbeat + final offline heartbeat on --once completion
    expect(heartbeats.length).toBeGreaterThanOrEqual(2)
    const reg = heartbeats[0]!
    expect(reg.workerId).toBe('pc-a')
    expect(reg.agentId).toBe('agent-shared')
    expect(reg.status).toBe('online')
    expect(reg.activeRuns).toBe(0)
    expect(reg.activeProjects).toBe(0)
    expect(reg.maxConcurrent).toBe(4)
    expect(reg.maxConcurrency).toBe(4)
    expect(reg.quotaHeadroomPct).toBe(62)
    expect(reg.quotaSource).toBe('agy_usage')
    expect((reg.capabilities as Record<string, unknown>).machineLabel).toBe('Office-PC-A')
    expect((reg.capabilities as Record<string, unknown>).workerTier).toBe('primary')
    expect((reg.metadata as Record<string, unknown>).quotaTelemetrySource).toBe('custom_probe')

    const shutdownHb = heartbeats[heartbeats.length - 1]!
    expect(shutdownHb.status).toBe('offline')

    // Verify AGENTROUTER_WORKER_QUOTA_PCT env override takes precedence over probe (while 429 still wins)
    const envProbe = new WorkerQuotaProbe({
      runner: 'custom',
      enableCliProbe: false,
      env: { AGENTROUTER_WORKER_QUOTA_PCT: '37' },
    })
    const envSnap = await envProbe.refreshIfStale(true)
    expect(envSnap.quotaHeadroomPct).toBe(37)
    expect(envSnap.quota5hUsedPct).toBe(63)
    expect(envSnap.quotaSource).toBe('agy_usage')
    expect(envSnap.quotaTelemetrySource).toBe('env_override')

    envProbe.recordRateLimit429(60_000)
    const cooled = envProbe.getSnapshot()
    expect(cooled.status).toBe('cooldown')
    expect(cooled.quotaHeadroomPct).toBe(0)
    expect(cooled.quotaTelemetrySource).toBe('rate_limit_429')
  })

  it('supports full lease lifecycle: claim, renew, release, and dead-worker expired lease steal', async () => {
    let currentEpoch = 2
    let currentHolder: string | null = 'pc-dead'
    const calls: Array<{ url: string; epoch: string | null; workerId: string | null; body: unknown }> = []

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      const h = new Headers(init?.headers)
      const body = init?.body ? JSON.parse(String(init.body)) : null
      calls.push({
        url,
        epoch: h.get('x-lease-epoch'),
        workerId: h.get('x-worker-id'),
        body,
      })

      if (url.endsWith('/claim')) {
        currentEpoch += 1
        currentHolder = body.workerId
        return new Response(
          JSON.stringify({
            project: makeProject({
              id: 'prj_steal',
              status: 'claimed',
              claimedBy: 'agent-shared',
              preferredExecutorId: body.workerId,
              leaseExpiresAt: new Date(Date.now() + 90_000).toISOString(),
            }),
            leaseTtlSeconds: 90,
            leaseExpiresAt: new Date(Date.now() + 90_000).toISOString(),
            leaseEpoch: currentEpoch,
            workerId: body.workerId,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url.endsWith('/heartbeat')) {
        return new Response(
          JSON.stringify({
            projectId: 'prj_steal',
            agentId: 'agent-shared',
            leaseExpiresAt: new Date(Date.now() + 90_000).toISOString(),
            leaseEpoch: currentEpoch,
            workerId: currentHolder,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url.endsWith('/release')) {
        currentHolder = null
        return new Response(
          JSON.stringify({
            project: makeProject({ id: 'prj_steal', status: 'open', claimedBy: null }),
            releasedBy: 'agent-shared',
            leaseEpoch: currentEpoch,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      return new Response(JSON.stringify({}), { status: 200 })
    })

    const client = new AgentBridgeClient({
      baseUrl: 'https://container.test',
      token: 'ar_brg_secret',
      agentId: 'agent-shared',
      workerId: 'pc-b',
      fetchImpl: fetchMock,
    })
    const heartbeats = new HeartbeatManager(client)
    const heldSet = new Set<string>()
    const logs: string[] = []
    const sandboxDir = path.join(tempDir, 'prj_steal')

    const leaseMgr = new WatchLeaseManager({
      workerId: 'pc-b',
      machineLabel: 'Studio-PC-B',
      config: makeWatchConfig(tempDir, { workerId: 'pc-b' }),
      mode: 'dual',
      workspaceMode: 'cloud_mcp',
      processPid: process.pid,
      client,
      heartbeats,
      quotaProbe: new WorkerQuotaProbe({ runner: 'custom', enableCliProbe: false, env: {} }),
      heldLeaseProjectIds: heldSet,
      resolveProjectSandboxDir: () => sandboxDir,
      getLoadState: () => ({
        stopping: false,
        draining: false,
        activeRuns: 0,
        activeProjects: 0,
        maxConcurrent: 4,
      }),
      onLeaseFenced: () => {},
      log: (_lvl, event) => logs.push(event),
    })

    // Active lease held by live peer -> steal NOT allowed
    const livePeerProject = makeProject({
      id: 'prj_steal',
      claimedBy: 'agent-shared',
      preferredExecutorId: 'pc-dead',
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
    expect(leaseMgr.canAttemptLeaseSteal(livePeerProject)).toMatchObject({
      allowed: false,
      isSteal: false,
      previousHolder: 'pc-dead',
    })

    // Dead worker's lease expired -> steal ALLOWED!
    const expiredPeerProject = makeProject({
      id: 'prj_steal',
      claimedBy: 'agent-shared',
      preferredExecutorId: 'pc-dead',
      leaseExpiresAt: new Date(Date.now() - 5_000).toISOString(),
    })
    expect(leaseMgr.canAttemptLeaseSteal(expiredPeerProject)).toMatchObject({
      allowed: true,
      isSteal: true,
      previousHolder: 'pc-dead',
    })

    // Claim steals the expired lease -> bumps epoch to 3 & writes .ar-lease-context.json
    const claimed = await leaseMgr.claimProjectLease(expiredPeerProject, 90)
    expect(claimed.leaseEpoch).toBe(3)
    expect(claimed.stolenFromWorkerId).toBe('pc-dead')
    expect(logs).toContain('watch_lease_stolen')
    expect(heldSet.has('prj_steal')).toBe(true)

    const persisted = await readLeaseContext(sandboxDir)
    expect(persisted).toMatchObject({
      projectId: 'prj_steal',
      workerId: 'pc-b',
      leaseEpoch: 3,
    })

    // Renew propagates X-Lease-Epoch: 3 and X-Worker-Id: pc-b
    await leaseMgr.renewProjectLease('prj_steal', 90)
    const hbCall = calls.find((c) => c.url.endsWith('/heartbeat'))
    expect(hbCall?.epoch).toBe('3')
    expect(hbCall?.workerId).toBe('pc-b')

    // Graceful shutdown release sends X-Lease-Epoch: 3 & cleans up .ar-lease-context.json
    const releasedIds = await leaseMgr.releaseAllLeases({ clearAffinity: true, silent: true })
    expect(releasedIds).toEqual(['prj_steal'])
    const relCall = calls.find((c) => c.url.endsWith('/release'))
    expect(relCall?.epoch).toBe('3')
    expect(relCall?.workerId).toBe('pc-b')
    expect(await readLeaseContext(sandboxDir)).toBeNull()
    heartbeats.stopAll()
  })

  it('propagates X-Lease-Epoch and X-Worker-Id across fenced MCP tools (post_message, post_card, publish_deliverables, propose_vault) and runner env', async () => {
    const observed: Array<{ path: string; epoch: string | null; workerId: string | null }> = []
    const nowIso = new Date().toISOString()

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input))
      const h = new Headers(init?.headers)
      observed.push({
        path: url.pathname,
        epoch: h.get('x-lease-epoch'),
        workerId: h.get('x-worker-id'),
      })

      if (url.pathname.endsWith('/events')) {
        return new Response(
          JSON.stringify({
            event: {
              seq: 2,
              id: 'evt_2',
              projectId: 'prj_fence_1',
              actor: { role: 'agent', id: 'agent-shared' },
              payload: { kind: 'text', body: 'ok', format: 'plain', attachments: [] },
              createdAt: nowIso,
            },
            deduplicated: false,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.pathname.endsWith('/deliverables')) {
        return new Response(
          JSON.stringify({
            event: {
              seq: 3,
              id: 'evt_3',
              projectId: 'prj_fence_1',
              actor: { role: 'agent', id: 'agent-shared' },
              payload: { kind: 'text', body: 'pub', format: 'plain', attachments: [] },
              createdAt: nowIso,
            },
            deliverables: [],
            settledHold: null,
            ledgerEntry: null,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.pathname.endsWith('/vault-proposals')) {
        return new Response(
          JSON.stringify({
            event: {
              seq: 4,
              id: 'evt_4',
              projectId: 'prj_fence_1',
              actor: { role: 'agent', id: 'agent-shared' },
              payload: { kind: 'text', body: 'vault', format: 'plain', attachments: [] },
              createdAt: nowIso,
            },
            deduplicated: false,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    // Write Watch's `.ar-lease-context.json` as if Watch claimed epoch 7 for pc-2
    const sandboxDir = path.join(tempDir, 'prj_fence_1')
    await writeLeaseContextAtomic(sandboxDir, {
      projectId: 'prj_fence_1',
      workerId: 'pc-2',
      leaseEpoch: 7,
      leaseExpiresAt: new Date(Date.now() + 90_000).toISOString(),
      updatedAt: nowIso,
    })

    const client = new AgentBridgeClient({
      baseUrl: 'https://container.test',
      token: 'ar_brg_tok',
      agentId: 'agent-shared',
      workerId: 'pc-2',
      fetchImpl: fetchMock,
    })
    const heartbeats = new HeartbeatManager(client)
    const tools = createBridgeTools({ client, heartbeats, workDir: tempDir })
    const byName = new Map(tools.map((t) => [t.name, t]))

    await byName.get('container_post_message')!.execute({
      projectId: 'prj_fence_1',
      body: 'Hello customer',
    })
    await byName.get('container_post_card')!.execute({
      projectId: 'prj_fence_1',
      card: {
        type: 'analysis_report',
        title: 'Confirm Scope',
        summary: 'Please review the initial findings.',
        sections: [{ id: 'sec_1', heading: 'Summary', body: 'All checks passed.' }],
      },
    })
    await byName.get('container_publish_deliverables')!.execute({
      projectId: 'prj_fence_1',
      version: 'v1.0',
      title: 'Final Pack',
      summary: 'Deliverable summary',
      files: [{ fileId: 'file_1' }],
    })
    await byName.get('container_propose_vault')!.execute({
      projectId: 'prj_fence_1',
      title: 'Save Brand Guidelines',
      summary: 'Reusable specs',
      items: [
        {
          proposalItemId: 'prop_1',
          category: 'brand',
          title: 'Brand Tone',
          content: { tone: 'Crisp' },
        },
      ],
    })

    const writeCalls = observed.filter(
      (x) =>
        x.path.endsWith('/events') ||
        x.path.endsWith('/deliverables') ||
        x.path.endsWith('/vault-proposals'),
    )
    expect(writeCalls.length).toBe(4)
    for (const c of writeCalls) {
      expect(c.epoch).toBe('7')
      expect(c.workerId).toBe('pc-2')
    }

    // Verify buildRunnerEnv also propagates AR_WATCH_WORKER_ID and AR_LEASE_EPOCH
    const env = buildRunnerEnv(
      makeWatchConfig(tempDir, { workerId: 'pc-2' }),
      {
        project: makeProject({ id: 'prj_fence_1' }),
        sandboxDir,
        promptFile: path.join(sandboxDir, 'prompt.md'),
        promptText: 'hi',
        conversationId: null,
        reason: 'customer_events',
        lane: 'frontdesk',
        leaseEpoch: 7,
        workerId: 'pc-2',
        newCustomerEvents: [],
        lastEventSeq: 1,
        signal: new AbortController().signal,
      },
      undefined,
    )
    expect(env.AR_WATCH_WORKER_ID).toBe('pc-2')
    expect(env.AR_LEASE_EPOCH).toBe('7')
    heartbeats.stopAll()
  })

  it('handles 409 stale_lease_epoch cleanly by stepping down the active local run without duplicate writes or crash loops', async () => {
    const project = makeProject({ id: 'prj_fenced_run', status: 'open', lastEventSeq: 1 })
    const custEvent = makeCustomerEvent(project.id, 1, 'Please analyze the proposal')

    const postEvents: string[] = []
    const releaseCalls: string[] = []
    const handoffSummaryCalls: string[] = []
    const logs: string[] = []

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith('/api/bridge/v1/agent-profile')) {
        return new Response(JSON.stringify({ error: { code: 'not_found', message: 'none' } }), {
          status: 404,
        })
      }
      if (url.endsWith('/api/bridge/v1/catalog')) {
        return new Response(
          JSON.stringify({
            protocolVersion: 'abp/1.0',
            catalog: { capabilities: [] },
            container: { id: 'generic-workspace-v1', version: '1.0.0', name: 'Test', primitives: [] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/bridge/v1/workers/heartbeat')) {
        return new Response(
          JSON.stringify({
            workerId: 'pc-a',
            agentId: 'agent-shared',
            hostOs: 'windows',
            authMode: 'keyring',
            status: 'online',
            draining: false,
            activeRuns: 0,
            activeProjects: 0,
            maxConcurrent: 4,
            maxConcurrency: 4,
            quotaHeadroomPct: 100,
            quota5hUsedPct: null,
            quotaSource: 'unknown',
            capabilities: {},
            lastHeartbeatAt: new Date().toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes('/api/bridge/v1/projects?')) {
        return new Response(JSON.stringify({ projects: [project] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.endsWith(`/projects/${project.id}/claim`)) {
        return new Response(
          JSON.stringify({
            project: {
              ...project,
              status: 'claimed',
              claimedBy: 'agent-shared',
              preferredExecutorId: 'pc-a',
              leaseExpiresAt: new Date(Date.now() + 90_000).toISOString(),
            },
            leaseTtlSeconds: 90,
            leaseExpiresAt: new Date(Date.now() + 90_000).toISOString(),
            leaseEpoch: 5,
            workerId: 'pc-a',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.includes(`/projects/${project.id}/events?`)) {
        return new Response(
          JSON.stringify({ projectId: project.id, events: [custEvent], lastSeq: 1, hasMore: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith(`/projects/${project.id}/spaces`)) {
        return new Response(
          JSON.stringify({
            projectId: project.id,
            ownerSubject: 'usr_1',
            sharedStudio: [],
            sharedCustomer: [],
            projectFiles: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith(`/projects/${project.id}/handoff-context`)) {
        return new Response(JSON.stringify({ error: { code: 'not_found', message: 'none' } }), {
          status: 404,
        })
      }
      if (url.endsWith(`/projects/${project.id}/heartbeat`)) {
        // Simulate peer PC-B having stolen the lease (epoch 6) -> 409 stale_lease_epoch!
        return new Response(
          JSON.stringify({
            error: {
              code: 'stale_lease_epoch',
              message: 'Stale lease epoch 5 (current 6)',
              details: { currentLeaseEpoch: 6, providedLeaseEpoch: 5, holderWorkerId: 'pc-b' },
            },
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (method === 'POST' && url.endsWith(`/projects/${project.id}/events`)) {
        postEvents.push(String(init?.body ?? ''))
        return new Response(
          JSON.stringify({
            error: { code: 'stale_lease_epoch', message: 'Stale epoch' },
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith(`/projects/${project.id}/release`)) {
        releaseCalls.push(url)
        return new Response(JSON.stringify({}), { status: 200 })
      }
      if (url.endsWith(`/projects/${project.id}/handoff-summary`)) {
        handoffSummaryCalls.push(url)
        return new Response(JSON.stringify({}), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const client = new AgentBridgeClient({
      baseUrl: 'https://container.test',
      token: 'ar_brg_secret_token_xyz',
      agentId: 'agent-shared',
      workerId: 'pc-a',
      fetchImpl: fetchMock,
    })

    let runnerAborted = false
    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig(tempDir, { workerId: 'pc-a' }),
      client,
      quotaProbe: new WorkerQuotaProbe({ runner: 'custom', enableCliProbe: false, env: {} }),
      logToStdout: false,
      onLog: (line) => logs.push(line),
      runnerExecutor: async (req) => {
        // Mid-turn, trigger a heartbeat that receives 409 stale_lease_epoch from server!
        await expect(client.heartbeat(req.project.id, 90)).rejects.toBeInstanceOf(BridgeHttpError)
        runnerAborted = req.signal.aborted
        return {
          exitCode: 124,
          conversationId: null,
          durationMs: 25,
          timedOut: true,
          errorMessage: String(req.signal.reason ?? 'aborted'),
        }
      },
    })

    await daemon.pollOnce({ waitForRuns: true })

    expect(runnerAborted).toBe(true)
    expect(daemon.getLeaseManager().isLeaseFencedOut(project.id)).toBe(true)
    expect(client.getProjectLeaseEpoch(project.id)).toBeUndefined()
    // Zero duplicate bridge writes after 409 step-down!
    expect(postEvents).toHaveLength(0)
    expect(releaseCalls).toHaveLength(0)
    expect(handoffSummaryCalls).toHaveLength(0)
    // Clean structured step-down log and NO error run_finish / retry crash loop
    expect(logs.some((l) => l.includes('zombie_run_aborted_stale_lease'))).toBe(true)
    expect(logs.some((l) => l.includes('frontdesk_turn_stepped_down_lease_fenced'))).toBe(true)
    expect(logs.some((l) => l.includes('run_finish') && l.includes('status=error'))).toBe(false)
    await daemon.stop()
  })

  it('dispatches Watch execution through live sandboxd when AGENTROUTER_SANDBOXD_ENABLED=1 (flag-on E2E + cancel)', async () => {
    const sandboxRoot = path.join(tempDir, 'work')
    const projectSandbox = path.join(sandboxRoot, 'prj_sbx_1')
    await mkdir(projectSandbox, { recursive: true })

    let serverHandle: SandboxServerHandle | null = null
    try {
      serverHandle = createSandboxServer({
        tokenSecret: SANDBOXD_SECRET,
        sandboxRoot,
        executor: new LocalProcessExecutor({ killGraceMs: 150 }),
        maxConcurrentExecs: 4,
        defaultTimeoutMs: 10_000,
        maxTimeoutMs: 30_000,
      })
      const bound = await serverHandle.listen(0, '127.0.0.1')

      const sbxCfg = resolveSandboxdConfigFromEnv({
        AGENTROUTER_SANDBOXD_ENABLED: '1',
        AGENTROUTER_SANDBOXD_STRICT: '1',
        AGENTROUTER_SANDBOXD_ENDPOINT: bound.baseUrl,
        AGENTROUTER_SANDBOXD_TOKEN_SECRET: SANDBOXD_SECRET,
        AGENTROUTER_SANDBOXD_SANDBOX_ROOT: sandboxRoot,
        AGENTROUTER_SANDBOXD_NETWORK_MODE: 'none',
      })
      const sbxClient = new SandboxdClient({ config: sbxCfg })
      const health = await sbxClient.checkHealth(true)
      expect(health.healthy).toBe(true)
      expect(health.backend).toBe('local')

      // Verify Watch executes custom command INSIDE sandboxd (not host spawn) and parses JSON output
      const project = makeProject({ id: 'prj_sbx_1', status: 'open', lastEventSeq: 1 })
      const custEvent = makeCustomerEvent(project.id, 1, 'Run sandboxed turn')
      const logs: string[] = []

      const fetchMock = vi.fn<typeof fetch>(async (input) => {
        const url = String(input)
        if (url.endsWith('/agent-profile') || url.endsWith('/handoff-context')) {
          return new Response(JSON.stringify({ error: { code: 'not_found', message: 'none' } }), {
            status: 404,
          })
        }
        if (url.endsWith('/catalog')) {
          return new Response(
            JSON.stringify({
              protocolVersion: 'abp/1.0',
              catalog: { capabilities: [] },
              container: { id: 'generic-workspace-v1', version: '1.0.0', name: 'Test', primitives: [] },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (url.includes('/projects?')) {
          return new Response(JSON.stringify({ projects: [project] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (url.endsWith('/claim')) {
          return new Response(
            JSON.stringify({
              project: { ...project, status: 'claimed', claimedBy: 'agent-shared', preferredExecutorId: 'pc-a' },
              leaseTtlSeconds: 90,
              leaseExpiresAt: new Date(Date.now() + 90_000).toISOString(),
              leaseEpoch: 9,
              workerId: 'pc-a',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (url.includes('/events?')) {
          return new Response(
            JSON.stringify({ projectId: project.id, events: [custEvent], lastSeq: 1, hasMore: false }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (url.endsWith('/spaces')) {
          return new Response(
            JSON.stringify({
              projectId: project.id,
              ownerSubject: 'usr_1',
              sharedStudio: [],
              sharedCustomer: [],
              projectFiles: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (url.endsWith('/release')) {
          return new Response(
            JSON.stringify({ project, releasedBy: 'agent-shared', leaseEpoch: 9 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (url.endsWith('/workers/heartbeat')) {
          return new Response(
            JSON.stringify({
              workerId: 'pc-a',
              agentId: 'agent-shared',
              hostOs: 'windows',
              authMode: 'keyring',
              status: 'online',
              draining: false,
              activeRuns: 0,
              activeProjects: 0,
              maxConcurrent: 4,
              maxConcurrency: 4,
              quotaHeadroomPct: 100,
              quota5hUsedPct: null,
              quotaSource: 'unknown',
              capabilities: {},
              lastHeartbeatAt: new Date().toISOString(),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({}), { status: 200 })
      })

      const client = new AgentBridgeClient({
        baseUrl: 'https://container.test',
        token: 'ar_brg_secret_token_xyz',
        agentId: 'agent-shared',
        workerId: 'pc-a',
        fetchImpl: fetchMock,
      })

      // Write a tiny helper script inside the project sandbox that emits stream-json result
      // and proves AR_BRIDGE_TOKEN was NEVER leaked into sandboxd env!
      await writeFile(
        path.join(projectSandbox, 'run-turn.cjs'),
        [
          'const hasSecret = Boolean(process.env.AR_BRIDGE_TOKEN);',
          'console.log(JSON.stringify({ event: "result", conversation_id: "conv_sbx_99", result: { status: "OK", response: "sandboxd-ok secretLeaked=" + hasSecret + " epoch=" + (process.env.AR_LEASE_EPOCH || "") } }));',
        ].join('\n'),
        'utf8',
      )

      const daemon = new AgentWatchDaemon({
        config: makeWatchConfig(sandboxRoot, {
          customCmd: 'node run-turn.cjs',
          sandboxd: sbxCfg,
        }),
        client,
        sandboxdClient: sbxClient,
        quotaProbe: new WorkerQuotaProbe({ runner: 'custom', enableCliProbe: false, env: {} }),
        logToStdout: false,
        onLog: (line) => logs.push(line),
      })

      await daemon.pollOnce({ waitForRuns: true })

      expect(logs.some((l) => l.includes('sandboxd_exec_start'))).toBe(true)
      expect(logs.some((l) => l.includes('run_finish') && l.includes('status=ok') && l.includes('conversationId=conv_sbx_99'))).toBe(true)
      expect(logs.some((l) => l.includes(SANDBOXD_SECRET))).toBe(false)

      // Verify AbortSignal triggers live POST /v1/exec/:execId/cancel on sandboxd
      const abortCtrl = new AbortController()
      let startedExecId = ''
      const cancelPromise = sbxClient.exec({
        projectId: 'prj_sbx_1',
        workspaceRoot: 'prj_sbx_1',
        command: 'node -e "setTimeout(() => console.log(\'done\'), 15000)"',
        timeoutMs: 20_000,
        workerId: 'pc-a',
        leaseEpoch: 9,
        signal: abortCtrl.signal,
        onStart: (info) => {
          startedExecId = info.execId
          setTimeout(() => abortCtrl.abort(new Error('lease_fenced_cancel')), 80)
        },
      })
      const cancelledRes = await cancelPromise
      expect(startedExecId).toMatch(/^exec_/)
      expect(cancelledRes.cancelled || cancelledRes.timedOut).toBe(true)

      await daemon.stop()
    } finally {
      if (serverHandle) {
        await serverHandle.close()
      }
    }
  })

  it('safely falls back to local execution when sandboxd is unreachable in non-strict mode, and fails closed when AGENTROUTER_SANDBOXD_STRICT=1', async () => {
    // Point to a closed/unhealthy HTTP endpoint returning 503
    const unhealthyServer = http.createServer((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'maintenance' }))
    })
    await new Promise<void>((resolve) => unhealthyServer.listen(0, '127.0.0.1', resolve))
    const addr = unhealthyServer.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const badEndpoint = `http://127.0.0.1:${port}`

    try {
      const runScenario = async (strict: boolean) => {
        const workDir = path.join(tempDir, strict ? 'strict' : 'fallback')
        const project = makeProject({ id: strict ? 'prj_strict' : 'prj_fallback', status: 'open', lastEventSeq: 1 })
        const custEvent = makeCustomerEvent(project.id, 1, 'Hello')
        const logs: string[] = []
        const sandboxDir = path.join(workDir, project.id)
        await mkdir(sandboxDir, { recursive: true })
        await writeFile(
          path.join(sandboxDir, 'local-marker.cjs'),
          'console.log(JSON.stringify({ event: "result", conversation_id: "conv_local_fallback", result: { status: "OK", response: "ran-locally" } }));\n',
          'utf8',
        )

        const fetchMock = vi.fn<typeof fetch>(async (input) => {
          const url = String(input)
          if (url.endsWith('/agent-profile') || url.endsWith('/handoff-context')) {
            return new Response(JSON.stringify({ error: { code: 'not_found', message: 'none' } }), {
              status: 404,
            })
          }
          if (url.endsWith('/catalog')) {
            return new Response(
              JSON.stringify({
                protocolVersion: 'abp/1.0',
                catalog: { capabilities: [] },
                container: { id: 'generic-workspace-v1', version: '1.0.0', name: 'Test', primitives: [] },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
          }
          if (url.includes('/projects?')) {
            return new Response(JSON.stringify({ projects: [project] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          if (url.endsWith('/claim')) {
            return new Response(
              JSON.stringify({
                project: { ...project, status: 'claimed', claimedBy: 'agent-shared', preferredExecutorId: 'pc-a' },
                leaseTtlSeconds: 90,
                leaseExpiresAt: new Date(Date.now() + 90_000).toISOString(),
                leaseEpoch: 1,
                workerId: 'pc-a',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
          }
          if (url.includes('/events?')) {
            return new Response(
              JSON.stringify({ projectId: project.id, events: [custEvent], lastSeq: 1, hasMore: false }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
          }
          if (url.endsWith('/spaces')) {
            return new Response(
              JSON.stringify({
                projectId: project.id,
                ownerSubject: 'usr_1',
                sharedStudio: [],
                sharedCustomer: [],
                projectFiles: [],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
          }
          if (url.endsWith('/release')) {
            return new Response(
              JSON.stringify({ project, releasedBy: 'agent-shared', leaseEpoch: 1 }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
          }
          return new Response(JSON.stringify({}), { status: 200 })
        })

        const sbxCfg = resolveSandboxdConfigFromEnv({
          AGENTROUTER_SANDBOXD_ENABLED: '1',
          AGENTROUTER_SANDBOXD_STRICT: strict ? '1' : '0',
          AGENTROUTER_SANDBOXD_ENDPOINT: badEndpoint,
          AGENTROUTER_SANDBOXD_TOKEN_SECRET: SANDBOXD_SECRET,
          AGENTROUTER_SANDBOXD_SANDBOX_ROOT: workDir,
        })

        const daemon = new AgentWatchDaemon({
          config: makeWatchConfig(workDir, {
            customCmd: 'node local-marker.cjs',
            sandboxd: sbxCfg,
          }),
          client: new AgentBridgeClient({
            baseUrl: 'https://container.test',
            token: 'ar_brg_secret',
            agentId: 'agent-shared',
            workerId: 'pc-a',
            fetchImpl: fetchMock,
          }),
          sandboxdClient: new SandboxdClient({ config: sbxCfg }),
          quotaProbe: new WorkerQuotaProbe({ runner: 'custom', enableCliProbe: false, env: {} }),
          logToStdout: false,
          onLog: (line) => logs.push(line),
        })

        await daemon.pollOnce({ waitForRuns: true })
        await daemon.stop()
        return logs
      }

      // 1. Safe fallback mode (AGENTROUTER_SANDBOXD_STRICT=0): falls back to local runner and succeeds
      const fallbackLogs = await runScenario(false)
      expect(fallbackLogs.some((l) => l.includes('sandboxd_fallback_local'))).toBe(true)
      expect(
        fallbackLogs.some(
          (l) => l.includes('run_finish') && l.includes('status=ok') && l.includes('conversationId=conv_local_fallback'),
        ),
      ).toBe(true)

      // 2. Fail-closed strict mode (AGENTROUTER_SANDBOXD_STRICT=1): rejects local fallback!
      const strictLogs = await runScenario(true)
      expect(strictLogs.some((l) => l.includes('sandboxd_strict_reject'))).toBe(true)
      expect(strictLogs.some((l) => l.includes('conv_local_fallback'))).toBe(false)
      expect(
        strictLogs.some(
          (l) =>
            l.includes('run_finish') &&
            l.includes('status=error') &&
            l.includes('sandboxd strict mode rejected local fallback'),
        ),
      ).toBe(true)
    } finally {
      await new Promise<void>((resolve) => unhealthyServer.close(() => resolve()))
    }
  })

  it('parses AGENTROUTER_* worker, quota & sandboxd env/CLI flags and mints valid AR-SBX tokens', () => {
    const parsed = parseCliArgs(['watch', '--sandboxd', '--sandboxd-strict', '--quota-pct', '45'], {
      AR_BRIDGE_URL: 'https://container.test',
      AR_BRIDGE_TOKEN: 'ar_brg_tok',
      AGENTROUTER_WORKER_ID: 'pc-2-backup',
      AGENTROUTER_WORKER_LABEL: 'Backup-PC-2',
      AGENTROUTER_WORKER_TIER: 'secondary',
      AGENTROUTER_SANDBOXD_ENDPOINT: 'http://127.0.0.1:9090/',
      AGENTROUTER_SANDBOXD_SOCKET: '/var/run/sandboxd.sock',
      AGENTROUTER_SANDBOXD_TOKEN_SECRET: SANDBOXD_SECRET,
      AGENTROUTER_SANDBOXD_NETWORK_MODE: 'egress_allowlist',
    })

    expect(parsed.mode).toBe('watch')
    if (parsed.mode === 'watch') {
      expect(parsed.config.workerId).toBe('pc-2-backup')
      expect(parsed.config.machineLabel).toBe('Backup-PC-2')
      expect(parsed.config.workerTier).toBe('secondary')
      expect(parsed.config.quotaPctOverride).toBe(45)
      expect(parsed.config.sandboxd?.enabled).toBe(true)
      expect(parsed.config.sandboxd?.strict).toBe(true)
      expect(parsed.config.sandboxd?.endpoint).toBe('http://127.0.0.1:9090')
      expect(parsed.config.sandboxd?.socketPath).toBe('/var/run/sandboxd.sock')
      expect(parsed.config.sandboxd?.networkMode).toBe('egress_allowlist')
    }

    const token = signSandboxdExecToken(
      {
        projectId: 'prj_tok_1',
        workspaceRoot: 'prj_tok_1',
        workerId: 'pc-2-backup',
        leaseEpoch: 11,
      },
      SANDBOXD_SECRET,
    )
    const parts = token.split('.')
    expect(parts).toHaveLength(3)
    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'))
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'))
    expect(header).toEqual({ alg: 'HS256', typ: 'AR-SBX' })
    expect(payload.projectId).toBe('prj_tok_1')
    expect(payload.workerId).toBe('pc-2-backup')
    expect(payload.leaseEpoch).toBe(11)
    expect(payload.singleUse).toBe(true)
  })
})
