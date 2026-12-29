// Route C Watch Discovery & >100-Project Starvation Regression Tests (Astra Section 4.2):
// 1. `kind='main'` and `kind='chat'` stay idle on creation (0 unsolicited AI turns) and wake on first user message
// 2. After >100 newer `chat` projects are created, a restarted Watch daemon (`knownProjects` empty)
//    still discovers and wakes the old `kind='main'` project via pending-work Bridge discovery
// 3. When an SSE wakeup arrives for a `projectId` NOT in `knownProjects` (beyond the 100-project cliff),
//    `handleSseWakeup` fetches the project via `GET /api/bridge/v1/projects/:id` and wakes it cleanly
// 4. Platform reply & mesh signals targeting an unknown old `main` project fetch it by ID instead of dropping it

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ContainerDefinitionSchema,
  type PlatformSignal,
  type Project,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '../src/client.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { AgentWatchDaemon, type RunnerTurnRequest } from '../src/watch.ts'
import { isBlankProjectEntry } from '../src/watch/types.ts'

const CONTAINER = ContainerDefinitionSchema.parse({
  id: 'route-c-watch-test-v1',
  version: '1.0.0',
  name: 'Route C Watch Discovery Test Container',
  description: 'Verifies >100-project discovery, SSE fetch-by-ID, and zero-auto-turn chat/main.',
  branding: { title: 'Test Desk', locale: 'zh-CN' },
  primitives: [
    { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
    { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
    { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
    { id: 'billing_credits', enabled: true, tier: 'standard', config: {} },
    { id: 'model_compute', enabled: false, tier: 'payg', config: {} },
  ],
  intake: {
    fields: [],
    vaultMount: { enabled: false, profileType: 'default', label: 'Vault', required: false },
  },
  stages: [],
})

describe('Route C Watch Discovery & >100-Project Starvation Fix', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('treats kind=main and kind=chat as idle zero-auto-turn entries until first user message', async () => {
    const server = new InMemoryContainerServer({ container: CONTAINER })
    const url = await server.start()
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-route-c-watch-idle-'))
    cleanups.push(async () => {
      await server.stop()
      await rm(workDir, { recursive: true, force: true })
    })

    const mainRes = await fetch(`${url}/api/container/v1/spaces/main`, {
      method: 'POST',
      headers: { 'X-Subject': 'usr_alice', 'Content-Type': 'application/json' },
      body: '{}',
    }).then((r) => r.json() as Promise<{ project: Project }>)

    const chatRes = await fetch(`${url}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'usr_alice', 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'chat' }),
    }).then((r) => r.json() as Promise<{ project: Project }>)

    expect(isBlankProjectEntry(mainRes.project)).toBe(true)
    expect(isBlankProjectEntry(chatRes.project)).toBe(true)

    const ranProjects: string[] = []
    const daemon = new AgentWatchDaemon({
      config: {
        url,
        token: server.bridgeToken,
        agentId: 'watch_idle_test',
        workDir,
        runner: 'agy',
        mode: 'dual',
        pollIntervalMs: 5000,
        leaseTtlSeconds: 120,
        once: true,
        maxConcurrentRuns: 2,
        runTimeoutMs: 30_000,
        agySkipPermissions: true,
        agyNoServer: true,
        smartStartupSeed: true,
        useSse: false,
      },
      logToStdout: false,
      runnerExecutor: async (req: RunnerTurnRequest) => {
        ranProjects.push(req.project.id)
        return { exitCode: 0, conversationId: `conv_${req.project.id}`, durationMs: 5 }
      },
    })

    // First poll: BOTH main and chat MUST seed idle with 0 AI turns!
    const sweep1 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep1.seededIdle).toContain(mainRes.project.id)
    expect(sweep1.seededIdle).toContain(chatRes.project.id)
    expect(ranProjects).toHaveLength(0)

    // User sends first message to chat -> NOW Watch triggers 1 turn!
    const msgRes = await fetch(`${url}/api/container/v1/projects/${chatRes.project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'usr_alice', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '帮我写一份周报提纲' }),
    })
    expect(msgRes.status).toBe(201)

    const sweep2 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep2.triggered).toEqual([chatRes.project.id])
    expect(ranProjects).toEqual([chatRes.project.id])
  })

  it('wakes an old kind=main project buried behind 115 newer chats after Watch restart (poll discovery + SSE fetch-by-ID)', async () => {
    const server = new InMemoryContainerServer({ container: CONTAINER })
    const url = await server.start()
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-route-c-watch-100plus-'))
    cleanups.push(async () => {
      await server.stop()
      await rm(workDir, { recursive: true, force: true })
    })

    // 1. Create the long-lived `main` assistant FIRST (#1)
    const mainCreated = await fetch(`${url}/api/container/v1/spaces/main`, {
      method: 'POST',
      headers: { 'X-Subject': 'usr_alice', 'Content-Type': 'application/json' },
      body: '{}',
    }).then((r) => r.json() as Promise<{ project: Project }>)
    const oldMainId = mainCreated.project.id

    // 2. Flood with 115 newer idle chats (#2..#116) — pushing oldMainId past the 100-project creation cliff!
    for (let i = 0; i < 115; i += 1) {
      const r = await fetch(`${url}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'X-Subject': 'usr_alice', 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'chat', title: `Quick Chat ${i}` }),
      })
      expect(r.status).toBe(201)
    }

    const client = new AgentBridgeClient({
      baseUrl: url,
      token: server.bridgeToken,
      agentId: 'watch_restarted',
    })

    // Verify `client.getProject(oldMainId)` fetches the old main directly even when >100 projects exist
    const directFetch = await client.getProject(oldMainId)
    expect(directFetch?.project.id).toBe(oldMainId)
    expect(directFetch?.project.kind).toBe('main')

    // 3. Simulate a fresh Watch restart (`knownProjects` is EMPTY) and an SSE wakeup arriving
    //    for `oldMainId` BEFORE any poll has cached it in `knownProjects`!
    const msg1Res = await fetch(`${url}/api/container/v1/projects/${oldMainId}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'usr_alice', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '主助理，帮我汇总今天所有空间进展' }),
    })
    expect(msg1Res.status).toBe(201)

    const wokenBySse: string[] = []
    const sseDaemon = new AgentWatchDaemon({
      config: {
        url,
        token: server.bridgeToken,
        agentId: 'watch_sse_fetch_by_id',
        workDir: path.join(workDir, 'sse-daemon'),
        runner: 'agy',
        mode: 'dual',
        pollIntervalMs: 5000,
        leaseTtlSeconds: 120,
        once: true,
        maxConcurrentRuns: 2,
        runTimeoutMs: 30_000,
        agySkipPermissions: true,
        agyNoServer: true,
        smartStartupSeed: true,
        useSse: false,
      },
      client,
      logToStdout: false,
      runnerExecutor: async (req: RunnerTurnRequest) => {
        wokenBySse.push(req.project.id)
        await client.postEvent(req.project.id, {
          payload: { kind: 'text', body: '已为您汇总今日空间进展。', format: 'plain', attachments: [] },
        })
        return { exitCode: 0, conversationId: 'conv_main_sse_1', durationMs: 5 }
      },
    })

    // White-box invoke `handleSseWakeup(oldMainId)` while `knownProjects` is completely EMPTY
    const internalSse = sseDaemon as unknown as {
      knownProjects: Map<string, Project>
      handleSseWakeup: (projectId: string) => Promise<void>
    }
    expect(internalSse.knownProjects.has(oldMainId)).toBe(false)
    await internalSse.handleSseWakeup(oldMainId)
    await sseDaemon.waitForIdle()

    expect(internalSse.knownProjects.has(oldMainId)).toBe(true)
    expect(wokenBySse).toEqual([oldMainId])

    // 4. Now send a SECOND customer message to `oldMainId` and boot a brand-new restarted Watch
    //    that ONLY runs `pollOnce()` (no prior state, no SSE yet) -> must discover & wake `oldMainId`
    //    despite 115 newer idle chats!
    const msg2Res = await fetch(`${url}/api/container/v1/projects/${oldMainId}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'usr_alice', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '再补充一下待审批事项' }),
    })
    expect(msg2Res.status).toBe(201)

    const wokenByPoll: string[] = []
    const restartedDaemon = new AgentWatchDaemon({
      config: {
        url,
        token: server.bridgeToken,
        agentId: 'watch_restarted_poll',
        workDir: path.join(workDir, 'poll-daemon'),
        runner: 'agy',
        mode: 'dual',
        pollIntervalMs: 5000,
        leaseTtlSeconds: 120,
        once: true,
        maxConcurrentRuns: 2,
        runTimeoutMs: 30_000,
        agySkipPermissions: true,
        agyNoServer: true,
        smartStartupSeed: true,
        useSse: false,
      },
      logToStdout: false,
      runnerExecutor: async (req: RunnerTurnRequest) => {
        wokenByPoll.push(req.project.id)
        return { exitCode: 0, conversationId: 'conv_main_poll_2', durationMs: 5 }
      },
    })

    const pollSummary = await restartedDaemon.pollOnce({ waitForRuns: true })
    expect(pollSummary.projectsScanned).toBe(100)
    expect(pollSummary.triggered).toContain(oldMainId)
    expect(wokenByPoll).toEqual([oldMainId])
  })

  it('fetches unknown old main project by ID when a platform.agent_reply signal arrives beyond the 100-project window', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-route-c-watch-signal-'))
    cleanups.push(async () => {
      await rm(workDir, { recursive: true, force: true })
    })

    const now = new Date().toISOString()
    const oldMainProject: Project = {
      id: 'prj_old_main_beyond_100',
      containerId: CONTAINER.id,
      subject: 'usr_alice',
      title: '主助理',
      kind: 'main',
      status: 'open',
      workflowMode: 'direct',
      deliveryReleaseMode: 'auto',
      paymentStatus: 'waived',
      uploadUnlocked: true,
      studioStatus: null,
      usageSummary: null,
      currentStageId: null,
      intakeData: { entry: 'blank_project' },
      mountedVaultProfileId: null,
      claimedBy: null,
      leaseExpiresAt: null,
      activeHoldId: null,
      lastEventSeq: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: now,
    }

    const getProjectMock = vi.fn(async (pid: string) =>
      pid === oldMainProject.id ? { project: oldMainProject } : null,
    )
    const listProjectsMock = vi.fn(async () => ({ projects: [] as Project[] }))

    const mockClient = {
      baseUrl: 'http://127.0.0.1:1',
      token: 'tok',
      agentId: 'watch_sig_test',
      getExecutorId: () => 'exec_sig_1',
      getWorkerId: () => 'exec_sig_1',
      setExecutorLoadProvider: () => {},
      setOnStaleLeaseEpoch: () => {},
      getProject: getProjectMock,
      listProjects: listProjectsMock,
    } as unknown as AgentBridgeClient

    const daemon = new AgentWatchDaemon({
      config: {
        url: 'http://127.0.0.1:1',
        token: 'tok',
        agentId: 'watch_sig_test',
        workDir,
        runner: 'agy',
        mode: 'dual',
        pollIntervalMs: 5000,
        leaseTtlSeconds: 120,
        once: true,
        maxConcurrentRuns: 2,
        runTimeoutMs: 30_000,
        agySkipPermissions: true,
        agyNoServer: true,
        smartStartupSeed: true,
        useSse: false,
      },
      client: mockClient,
      logToStdout: false,
    })

    const signal: PlatformSignal = {
      seq: 42,
      id: 'sig_reply_42',
      topic: 'platform.agent_reply',
      severity: 'info',
      status: 'pending',
      source: 'thread_ui',
      projectId: oldMainProject.id,
      threadId: 'thr_1',
      subject: 'usr_alice',
      actorRole: 'platform_agent',
      actorId: 'platform_bot',
      title: 'Platform reply',
      summary: 'Your request has been completed',
      payload: {
        threadId: 'thr_1',
        messageId: 'msg_42',
        body: '处理已完成',
        deliveryPolicy: {
          notifyCustomer: 'when_idle',
          expectAgentReply: false,
          maxAutoHops: 1,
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
      createdAt: now,
      updatedAt: now,
    }

    const res = await daemon.handleIncomingPlatformReplySignal(signal, { deferSchedule: true })
    expect(res.status).toBe('enqueued_wakeup')
    expect(getProjectMock).toHaveBeenCalledWith(oldMainProject.id)
    expect(listProjectsMock).not.toHaveBeenCalled()
  })
})
