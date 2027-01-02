// Security & Isolation Tests for Watch Parent vs Child Runner/MCP Scoped Lease Tokens.
import { mkdtemp, rm, utimes } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProjectSchema } from '@agentrouter-top/container-protocol'
import { createLeaseContextTokenRefresher } from '../cli/run-mcp.ts'
import { AgentBridgeClient } from '../client.ts'
import { redactSecrets } from '../edge-filter.ts'
import { HeartbeatManager } from '../heartbeat.ts'
import {
  readLeaseContext,
  writeLeaseContextAtomic,
} from './lease-context.ts'
import { WatchLeaseManager } from './lease-manager.ts'
import { buildAgyWarmFrontdeskCommand, buildRunnerCommand, buildRunnerEnv } from './runner-command.ts'
import type { RunnerTurnRequest, WatchConfig } from './types.ts'
import { WorkerQuotaProbe } from './worker-quota-probe.ts'

const tempDirs: string[] = []
const savedEnvKeys = [
  'AR_OPERATOR_TOKEN',
  'AR_ADMIN_TOKEN',
  'OPERATOR_TOKEN',
  'ADMIN_TOKEN',
  'BRIDGE_TOKEN',
  'AR_STORE_TELEMETRY_TOKEN',
  'AGENTROUTER_SANDBOXD_TOKEN_SECRET',
  'SANDBOXD_TOKEN_SECRET',
] as const
const originalEnvSnapshot: Record<string, string | undefined> = {}

afterEach(async () => {
  for (const key of savedEnvKeys) {
    if (key in originalEnvSnapshot) {
      const val = originalEnvSnapshot[key]
      if (val === undefined) delete process.env[key]
      else process.env[key] = val
      delete originalEnvSnapshot[key]
    }
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeConfig(overrides: Partial<WatchConfig> = {}): WatchConfig {
  return {
    url: 'http://127.0.0.1:4100',
    token: 'ar_brg_global_daemon_token_DO_NOT_LEAK',
    agentId: 'watch-parent-01',
    workDir: '/tmp/ar-work',
    runner: 'agy',
    pollIntervalMs: 1000,
    leaseTtlSeconds: 180,
    once: false,
    maxConcurrentRuns: 2,
    runTimeoutMs: 60_000,
    agySkipPermissions: true,
    agyNoServer: true,
    smartStartupSeed: true,
    useServer: true,
    ...overrides,
  }
}

function makeReq(overrides: Partial<RunnerTurnRequest> = {}): RunnerTurnRequest {
  const project = ProjectSchema.parse({
    id: 'prj_scoped_01',
    containerId: 'generic-workspace-v1',
    subject: 'usr_alpha',
    serviceKey: 'doc-studio',
    title: 'Scoped Isolation Test',
    brief: 'brief',
    status: 'in_progress',
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
  })
  return {
    project,
    sandboxDir: '/tmp/ar-work/prj_scoped_01',
    promptFile: '/tmp/ar-work/prj_scoped_01/.ar-frontdesk-prompt.md',
    promptText: 'Execute project turn',
    conversationId: null,
    reason: 'customer_events',
    lane: 'frontdesk',
    newCustomerEvents: [],
    lastEventSeq: 1,
    signal: new AbortController().signal,
    ...overrides,
  }
}

describe('Watch Parent vs Child Runner/MCP Project-Scoped Lease Token Isolation', () => {
  it('injects ONLY req.leaseToken (never global config.token) into buildRunnerEnv and scrubs parent operator/admin/daemon secrets', () => {
    for (const key of savedEnvKeys) {
      originalEnvSnapshot[key] = process.env[key]
    }
    process.env.AR_OPERATOR_TOKEN = 'ar_op_parent_secret_999'
    process.env.AR_ADMIN_TOKEN = 'ar_adm_parent_secret_999'
    process.env.OPERATOR_TOKEN = 'op_parent_secret_999'
    process.env.ADMIN_TOKEN = 'adm_parent_secret_999'
    process.env.BRIDGE_TOKEN = 'ar_brg_parent_raw_secret_999'
    process.env.AR_STORE_TELEMETRY_TOKEN = 'art_telemetry_secret_999'
    process.env.AGENTROUTER_SANDBOXD_TOKEN_SECRET = 'sbx_secret_999'
    process.env.SANDBOXD_TOKEN_SECRET = 'sbx_secret_legacy_999'

    const config = makeConfig()
    const scopedLeaseToken = 'eyJ0eXAiOiJicmlkZ2VfcHJvamVjdF9sZWFzZSJ9.mockSig123456'
    const leaseTokenExpiresAt = '2027-01-02T12:00:00.000Z'
    const req = makeReq({
      leaseEpoch: 3,
      leaseToken: scopedLeaseToken,
      leaseTokenExpiresAt,
    })

    const env = buildRunnerEnv(config, req, 'Gemini Helium (High)')
    expect(env.AR_BRIDGE_TOKEN).toBe(scopedLeaseToken)
    expect(env.AR_WATCH_BRIDGE_TOKEN).toBe(scopedLeaseToken)
    expect(env.AR_BRIDGE_TOKEN).not.toBe(config.token)
    expect(env.AR_WATCH_BRIDGE_TOKEN).not.toBe(config.token)
    expect(env.AR_LEASE_EPOCH).toBe('3')
    expect(env.AR_LEASE_TOKEN_EXPIRES_AT).toBe(leaseTokenExpiresAt)

    // Verify zero global token or privileged parent secret survives in child env
    for (const key of savedEnvKeys) {
      expect(env[key], `Expected ${key} to be scrubbed from child env`).toBeUndefined()
    }
    expect(Object.values(env)).not.toContain(config.token)

    // Also verify buildRunnerCommand & buildAgyWarmFrontdeskCommand propagate the scoped env
    const coldCmd = buildRunnerCommand(config, req)
    expect(coldCmd.env.AR_BRIDGE_TOKEN).toBe(scopedLeaseToken)
    expect(coldCmd.env.AR_WATCH_BRIDGE_TOKEN).toBe(scopedLeaseToken)
    expect(coldCmd.env.AR_OPERATOR_TOKEN).toBeUndefined()

    const warmCmd = buildAgyWarmFrontdeskCommand(config, req)
    expect(warmCmd.env.AR_BRIDGE_TOKEN).toBe(scopedLeaseToken)
    expect(warmCmd.env.AR_WATCH_BRIDGE_TOKEN).toBe(scopedLeaseToken)
    expect(warmCmd.env.AR_ADMIN_TOKEN).toBeUndefined()
  })

  it('persists leaseToken on claim & heartbeat renewal in WatchLeaseManager and refreshes MCP child client dynamically without global BRIDGE_TOKEN', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-lease-ctx-mcp-'))
    tempDirs.push(tmpDir)
    const sandboxDir = path.join(tmpDir, 'prj_scoped_01')

    const token1 = 'eyJzdWIiOiJwcmpfc2NvcGVkXzAxIiwiZXBvY2giOjF9.sig_epoch_1'
    const token2 = 'eyJzdWIiOiJwcmpfc2NvcGVkXzAxIiwiZXBvY2giOjJ9.sig_epoch_2'
    const exp1 = '2027-01-02T12:05:00.000Z'
    const exp2 = '2027-01-02T12:10:00.000Z'

    const issuedTokens: string[] = []
    const heldLeaseProjectIds = new Set<string>()
    const project = makeReq().project

    const mockClient = {
      agentId: 'watch-parent-01',
      claimProject: vi.fn(async () => ({
        project,
        leaseTtlSeconds: 180,
        leaseExpiresAt: exp1,
        leaseEpoch: 1,
        workerId: 'worker-01',
        leaseToken: token1,
        leaseTokenExpiresAt: exp1,
      })),
      heartbeat: vi.fn(async () => ({
        projectId: project.id,
        agentId: 'watch-parent-01',
        leaseExpiresAt: exp2,
        leaseEpoch: 2,
        workerId: 'worker-01',
        leaseToken: token2,
        leaseTokenExpiresAt: exp2,
      })),
      setProjectLeaseEpoch: vi.fn(),
      getProjectLeaseEpoch: vi.fn(() => 1),
      clearProjectLeaseEpoch: vi.fn(),
    } as unknown as AgentBridgeClient

    const heartbeats = new HeartbeatManager(mockClient)
    const quotaProbe = new WorkerQuotaProbe({ runner: 'agy', enableCliProbe: false })
    const leaseManager = new WatchLeaseManager({
      workerId: 'worker-01',
      config: makeConfig({ workDir: tmpDir }),
      mode: 'dual',
      workspaceMode: 'cloud_mcp',
      processPid: process.pid,
      client: mockClient,
      heartbeats,
      quotaProbe,
      heldLeaseProjectIds,
      resolveProjectSandboxDir: () => sandboxDir,
      getLoadState: () => ({
        stopping: false,
        draining: false,
        activeRuns: 1,
        activeProjects: 1,
        maxConcurrent: 2,
      }),
      onLeaseFenced: () => {},
      onLeaseTokenIssued: (_pid, tok) => issuedTokens.push(tok),
      log: () => {},
    })

    // 1. Claim persists token1 into HeldProjectLease and .ar-lease-context.json
    const claimed = await leaseManager.claimProjectLease(project, 180)
    expect(claimed.leaseToken).toBe(token1)
    expect(leaseManager.getLeaseToken(project.id)).toBe(token1)
    expect(leaseManager.getLeaseTokenExpiresAt(project.id)).toBe(exp1)
    expect(issuedTokens).toEqual([token1])

    const persisted1 = await readLeaseContext(sandboxDir)
    expect(persisted1?.leaseToken).toBe(token1)
    expect(persisted1?.leaseTokenExpiresAt).toBe(exp1)
    expect(persisted1?.leaseEpoch).toBe(1)

    // 2. Child MCP client initialized with token1 + refresher picks up token1, then dynamically refreshes to token2 on heartbeat renewal!
    const sentAuthHeaders: string[] = []
    const observedEpochs: number[] = []
    const mockFetch: typeof fetch = vi.fn(async (_input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      sentAuthHeaders.push(headers.Authorization ?? headers.authorization ?? '')
      return new Response(
        JSON.stringify({ projectId: project.id, events: [], lastSeq: 0, hasMore: false }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    let childClient!: AgentBridgeClient
    const refresher = createLeaseContextTokenRefresher({
      fallbackToken: token1,
      projectId: project.id,
      sandboxDir,
      onLeaseEpoch: (pid, epoch) => {
        observedEpochs.push(epoch)
        childClient?.setProjectLeaseEpoch(pid, epoch)
      },
    })
    childClient = new AgentBridgeClient({
      baseUrl: 'http://127.0.0.1:4100',
      token: token1,
      tokenProvider: () => refresher.getToken(),
      agentId: 'watch-parent-01',
      fetchImpl: mockFetch,
    })

    await childClient.getEvents(project.id)
    expect(childClient.token).toBe(token1)
    expect(sentAuthHeaders[0]).toBe(`Bearer ${token1}`)

    // 3. Watch parent renews lease -> token2 written atomically to .ar-lease-context.json
    await leaseManager.renewProjectLease(project.id, 180)
    expect(leaseManager.getLeaseToken(project.id)).toBe(token2)
    expect(issuedTokens).toEqual([token1, token2])

    // Bump mtime cleanly by +2s so coarse filesystem timestamp resolution never masks the update
    const ctxPath = path.join(sandboxDir, '.ar-lease-context.json')
    const futureDate = new Date(Date.now() + 2_000)
    await utimes(ctxPath, futureDate, futureDate)

    // 4. Next child MCP call transparently uses refreshed token2 & epoch 2 without global BRIDGE_TOKEN!
    await childClient.getEvents(project.id)
    expect(childClient.token).toBe(token2)
    expect(sentAuthHeaders[1]).toBe(`Bearer ${token2}`)
    expect(observedEpochs).toContain(2)
    expect(refresher.getRedactedSecrets()).toEqual(expect.arrayContaining([token1, token2]))

    // 5. Also verify foreign projectId in .ar-lease-context.json is ignored by refresher
    await writeLeaseContextAtomic(sandboxDir, {
      projectId: 'prj_different_project',
      workerId: 'worker-01',
      leaseEpoch: 99,
      leaseExpiresAt: exp2,
      leaseToken: 'wrong_project_token',
      updatedAt: new Date().toISOString(),
    })
    const futureDate2 = new Date(Date.now() + 4_000)
    await utimes(ctxPath, futureDate2, futureDate2)
    expect(refresher.getToken()).toBe(token2)

    heartbeats.stopAll()
  })

  it('redacts both scoped leaseToken and AR_WATCH_BRIDGE_TOKEN in logs and error strings', () => {
    const leaseTok = 'eyJ0eXAiOiJicmlkZ2VfcHJvamVjdF9sZWFzZSJ9.secretSig9999'
    const raw = `Error AR_WATCH_BRIDGE_TOKEN=${leaseTok} token=${leaseTok} Bearer ${leaseTok}`
    const scrubbed = redactSecrets(raw, [leaseTok])
    expect(scrubbed).not.toContain(leaseTok)
    expect(scrubbed).toContain('AR_WATCH_BRIDGE_TOKEN=[REDACTED]')
    expect(scrubbed).toContain('Bearer [REDACTED]')
  })
})
