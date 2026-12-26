import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '../src/client.ts'
import { executeWatchDrainCli, parseCliArgs } from '../src/cli.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import {
  AgentWatchDaemon,
  clearDrainMarker,
  getDrainMarkerPath,
  getGlobalDrainMarkerPath,
  readMatchingDrainMarker,
  readWatchState,
  saveWatchState,
  sleep,
  writeDrainMarker,
  type ProjectWatchState,
  type RunnerTurnRequest,
  type RunnerTurnResult,
  type WatchConfig,
} from '../src/watch.ts'

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  stepMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(stepMs)
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

function makeWatchConfig(params: {
  baseUrl: string
  token: string
  agentId: string
  workDir: string
  pollIntervalMs?: number
}): WatchConfig {
  return {
    url: params.baseUrl,
    token: params.token,
    agentId: params.agentId,
    workDir: params.workDir,
    runner: 'custom',
    mode: 'dual',
    workspaceMode: 'cloud_mcp',
    pollIntervalMs: params.pollIntervalMs ?? 250,
    leaseTtlSeconds: 120,
    once: false,
    logFile: '',
    maxConcurrentRuns: 3,
    maxConcurrentFrontdesk: 4,
    maxConcurrentWorkers: 2,
    runTimeoutMs: 30_000,
    frontdeskTimeoutMs: 30_000,
    agySkipPermissions: true,
    agyNoServer: true,
    useServer: false,
    useSse: false,
    smartStartupSeed: false,
    emitCoordinatorReceipts: false,
  }
}

function makeProjectState(
  projectId: string,
  overrides: Partial<ProjectWatchState> = {},
): ProjectWatchState {
  return {
    version: 1,
    projectId,
    runner: 'agy',
    conversationId: null,
    frontdeskConversationId: null,
    workerConversationId: null,
    specialistConversations: {},
    lastHandledSeq: 0,
    initialized: true,
    lastRunAt: null,
    lastRunStatus: null,
    lastError: null,
    turnCount: 0,
    workerTurnCount: 0,
    lastWorkerRunAt: null,
    lastWorkerStatus: null,
    lastWorkerError: null,
    transcriptCursors: {},
    ...overrides,
  }
}

describe('Watch Daemon Zero-Drop Drain-then-Swap (Pillar 3)', () => {
  const cleanupFns: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop()!
      await fn().catch(() => {})
    }
  })

  it('completes in-flight active turn cleanly on drain(), rejects new intake, and releases leases silently', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-drain-zero-drop-'))
    cleanupFns.push(() => rm(tmpDir, { recursive: true, force: true }))

    const server = new InMemoryContainerServer({ bridgeToken: 'ar_brg_drain_test' })
    const baseUrl = await server.start()
    cleanupFns.push(() => server.stop())

    const subject = 'cust_drain_1'
    const createA = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Project A In-Flight' }),
    })
    const { project: projectA } = (await createA.json()) as { project: { id: string } }
    await fetch(`${baseUrl}/api/container/v1/projects/${projectA.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: 'Hello Project A' }),
    })

    const client = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_drain_test',
      agentId: 'watch-old',
      executorId: 'exec-old',
    })

    const releaseCalls: Array<{
      projectId: string
      options?: { clearAffinity?: boolean; silent?: boolean }
    }> = []
    const origRelease = client.releaseProject.bind(client)
    client.releaseProject = async (projectId, reason, options) => {
      releaseCalls.push({ projectId, options })
      return origRelease(projectId, reason, options)
    }

    const heartbeatStatuses: Array<string | undefined> = []
    client.sendExecutorHeartbeat = async (input) => {
      heartbeatStatuses.push(input.status)
      return {
        executorId: input.executorId,
        status: input.status ?? 'online',
        activeRuns: input.activeRuns ?? 0,
        maxConcurrent: input.maxConcurrent ?? 4,
        lastSeenAt: new Date().toISOString(),
      }
    }

    const logs: string[] = []
    let turnStartedResolve!: () => void
    const turnStarted = new Promise<void>((resolve) => {
      turnStartedResolve = resolve
    })
    let releaseTurnResolve!: () => void
    const releaseTurn = new Promise<void>((resolve) => {
      releaseTurnResolve = resolve
    })

    const executedProjects: string[] = []
    let signalWasAbortedDuringTurn = false

    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        baseUrl,
        token: 'ar_brg_drain_test',
        agentId: 'watch-old',
        workDir: tmpDir,
      }),
      client,
      logToStdout: false,
      onLog: (line) => logs.push(line),
      runnerExecutor: async (req: RunnerTurnRequest): Promise<RunnerTurnResult> => {
        executedProjects.push(req.project.id)
        turnStartedResolve()
        await releaseTurn
        signalWasAbortedDuringTurn = req.signal.aborted
        await client.postEvent(req.project.id, {
          payload: {
            kind: 'text',
            body: 'Final reply completed cleanly during drain!',
            format: 'markdown',
            attachments: [],
          },
        })
        return {
          exitCode: 0,
          conversationId: `conv_${req.project.id}`,
          durationMs: 45,
          responseText: 'Final reply completed cleanly during drain!',
          usage: {
            inputTokens: 120,
            cacheReadTokens: 20,
            outputTokens: 60,
            model: 'Gemini Helium (Low)',
          },
        }
      },
    })

    // Trigger Project A run (non-blocking)
    const firstSweep = await daemon.pollOnce({ waitForRuns: false })
    expect(firstSweep.triggered).toEqual([projectA.id])
    await turnStarted

    // Initiate graceful drain while Project A is actively running
    const drainPromise = daemon.drain({ reason: 'rolling_upgrade', maxWaitMs: 10_000 })
    expect(daemon.isDraining()).toBe(true)

    await waitForCondition(() => heartbeatStatuses.includes('draining'))
    expect(logs.some((l) => l.includes('watch_draining') && l.includes('frontdeskActive=1'))).toBe(
      true,
    )

    // Create Project B while Old Watch is draining — Old Watch MUST NOT claim it!
    const createB = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Project B New Traffic' }),
    })
    const { project: projectB } = (await createB.json()) as { project: { id: string } }
    await fetch(`${baseUrl}/api/container/v1/projects/${projectB.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: 'Hello Project B' }),
    })

    const duringDrainPoll = await daemon.pollOnce({ waitForRuns: false })
    expect(duringDrainPoll.triggered).toEqual([])
    expect(duringDrainPoll.projectsScanned).toBe(0)
    expect(executedProjects).toEqual([projectA.id])

    // Allow Project A's slow turn to complete
    releaseTurnResolve()
    await drainPromise

    // Active turn completed cleanly without abort
    expect(signalWasAbortedDuringTurn).toBe(false)
    expect(executedProjects).toEqual([projectA.id])

    // Final reply and usage were flushed to the server
    const eventsRes = await client.getEvents(projectA.id, { afterSeq: 0, limit: 50 })
    expect(
      eventsRes.events.some(
        (e) =>
          e.actor.role === 'agent' &&
          e.payload.kind === 'text' &&
          e.payload.body.includes('Final reply completed cleanly during drain!'),
      ),
    ).toBe(true)

    const usageRes = await fetch(`${baseUrl}/api/container/v1/projects/${projectA.id}/usage`, {
      headers: { 'X-Subject': subject },
    })
    const usageData = (await usageRes.json()) as {
      usageSummary: { outputTokens: number; billableTokens: number }
    }
    expect(usageData.usageSummary.outputTokens).toBeGreaterThanOrEqual(60)
    expect(usageData.usageSummary.billableTokens).toBeGreaterThan(0)

    // Lease released with clearAffinity: true, silent: true
    expect(
      releaseCalls.some(
        (c) =>
          c.projectId === projectA.id &&
          c.options?.clearAffinity === true &&
          c.options?.silent === true,
      ),
    ).toBe(true)

    // Lifecycle heartbeats & logs transitioned cleanly: draining -> offline, watch_drained -> watch_stopped
    expect(heartbeatStatuses).toContain('draining')
    expect(heartbeatStatuses[heartbeatStatuses.length - 1]).toBe('offline')
    expect(logs.some((l) => l.includes('watch_drained'))).toBe(true)
    expect(logs.some((l) => l.includes('watch_stopped'))).toBe(true)
  })

  it('drains via watch-drain.<pid>.json inside start() loop while overlapping new Watch serves other projects immediately', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-drain-marker-'))
    cleanupFns.push(() => rm(tmpDir, { recursive: true, force: true }))

    const server = new InMemoryContainerServer({ bridgeToken: 'ar_brg_marker_test' })
    const baseUrl = await server.start()
    cleanupFns.push(() => server.stop())

    const subject = 'cust_marker_overlap'
    const createA = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Project A Old Watch' }),
    })
    const { project: projectA } = (await createA.json()) as { project: { id: string } }
    await fetch(`${baseUrl}/api/container/v1/projects/${projectA.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: 'Work on A' }),
    })

    const oldLogs: string[] = []
    let oldTurnStartedResolve!: () => void
    const oldTurnStarted = new Promise<void>((resolve) => {
      oldTurnStartedResolve = resolve
    })
    let oldTurnReleaseResolve!: () => void
    const oldTurnRelease = new Promise<void>((resolve) => {
      oldTurnReleaseResolve = resolve
    })

    // Use real process.pid for Old Watch so `isProcessAlive(oldPid)` returns true for New Watch overlap check!
    const oldPid = process.pid
    const newPid = process.pid + 99_999

    const oldClient = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_marker_test',
      agentId: 'watch-shared-agent',
      executorId: 'exec-shared-host',
    })
    const oldDaemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        baseUrl,
        token: 'ar_brg_marker_test',
        agentId: 'watch-shared-agent',
        workDir: tmpDir,
        pollIntervalMs: 3_000, // Long poll interval proves 500ms drain poller triggers promptly!
      }),
      client: oldClient,
      processPid: oldPid,
      drainPollIntervalMs: 40,
      logToStdout: false,
      onLog: (line) => oldLogs.push(line),
      runnerExecutor: async (req) => {
        oldTurnStartedResolve()
        await oldTurnRelease
        await oldClient.postEvent(req.project.id, {
          payload: {
            kind: 'text',
            body: 'Old Watch finished Project A cleanly',
            format: 'markdown',
            attachments: [],
          },
        })
        return {
          exitCode: 0,
          conversationId: 'conv_old_a',
          durationMs: 30,
          responseText: 'Old Watch finished Project A cleanly',
        }
      },
    })

    const oldStartPromise = oldDaemon.start()
    await oldTurnStarted

    // Write per-PID drain marker file for Old Watch
    const markerPath = await writeDrainMarker(tmpDir, {
      targetPid: oldPid,
      reason: 'rolling_restart_script',
      maxWaitMs: 10_000,
    })
    expect(markerPath).toBe(getDrainMarkerPath(tmpDir, oldPid))

    // Old Watch should detect marker rapidly (well before 3000ms pollIntervalMs) and acknowledge it
    await waitForCondition(async () => {
      if (!oldDaemon.isDraining()) return false
      try {
        const raw = JSON.parse(await readFile(markerPath, 'utf8')) as {
          acknowledgedAt?: string
          activeProjectIds?: string[]
        }
        return Boolean(raw.acknowledgedAt && raw.activeProjectIds?.includes(projectA.id))
      } catch {
        return false
      }
    }, 2_000)

    // Create Project B while Old Watch is still finishing Project A
    const createB = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Project B New Watch' }),
    })
    const { project: projectB } = (await createB.json()) as { project: { id: string } }
    await fetch(`${baseUrl}/api/container/v1/projects/${projectB.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: 'Work on B' }),
    })

    // Start overlapping New Watch sharing the EXACT same workDir + agentId
    const newClient = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_marker_test',
      agentId: 'watch-shared-agent',
      executorId: 'exec-shared-host',
    })
    const newExecutedProjects: string[] = []
    const newDaemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        baseUrl,
        token: 'ar_brg_marker_test',
        agentId: 'watch-shared-agent',
        workDir: tmpDir,
      }),
      client: newClient,
      processPid: newPid,
      logToStdout: false,
      runnerExecutor: async (req) => {
        newExecutedProjects.push(req.project.id)
        await newClient.postEvent(req.project.id, {
          payload: {
            kind: 'text',
            body: 'New Watch served Project B immediately',
            format: 'markdown',
            attachments: [],
          },
        })
        return {
          exitCode: 0,
          conversationId: 'conv_new_b',
          durationMs: 15,
          responseText: 'New Watch served Project B immediately',
        }
      },
    })

    const newSweep = await newDaemon.pollOnce({ waitForRuns: true })
    // New Watch skipped in-flight Project A and immediately served Project B!
    expect(newSweep.skippedInFlight).toContain(projectA.id)
    expect(newSweep.triggered).toEqual([projectB.id])
    expect(newExecutedProjects).toEqual([projectB.id])

    // Now let Old Watch finish Project A -> Old Watch removes its per-PID drain marker and exits cleanly
    oldTurnReleaseResolve()
    await oldStartPromise

    expect(oldLogs.some((l) => l.includes('watch_drained'))).toBe(true)
    const remainingFiles = await readdir(tmpDir)
    expect(remainingFiles).not.toContain(`watch-drain.${oldPid}.json`)

    await newDaemon.stop()
  })

  it('guards global watch-drain.json by timestamp so a newly started Watch does NOT drain itself', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-drain-global-guard-'))
    cleanupFns.push(() => rm(tmpDir, { recursive: true, force: true }))

    const oldStartedAtMs = Date.now() - 5_000
    const globalPath = await writeDrainMarker(tmpDir, {
      targetPid: 'all',
      reason: 'global_upgrade',
    })
    expect(globalPath).toBe(getGlobalDrainMarkerPath(tmpDir))

    // Old Watch (started BEFORE global marker) matches and should drain
    const oldMatch = await readMatchingDrainMarker(tmpDir, 1001, oldStartedAtMs)
    expect(oldMatch).not.toBeNull()
    expect(oldMatch?.targetPid).toBe('all')

    // New Watch (started AT or AFTER global marker) MUST NOT match
    const newStartedAtMs = oldMatch!.requestedAtMs
    expect(await readMatchingDrainMarker(tmpDir, 2002, newStartedAtMs)).toBeNull()
    expect(await readMatchingDrainMarker(tmpDir, 2002, newStartedAtMs + 50)).toBeNull()

    // clearDrainMarker leaves global watch-drain.json untouched, while deleting per-PID markers
    await clearDrainMarker(globalPath)
    expect(await readMatchingDrainMarker(tmpDir, 1001, oldStartedAtMs)).not.toBeNull()

    const perPidPath = await writeDrainMarker(tmpDir, { targetPid: 3003, reason: 'targeted' })
    expect(await readMatchingDrainMarker(tmpDir, 3003, Date.now() + 10_000)).not.toBeNull()
    await clearDrainMarker(perPidPath)
    expect(await readMatchingDrainMarker(tmpDir, 3003, Date.now() + 10_000)).toBeNull()

    // Live daemon verification: a new Watch started AFTER global watch-drain.json stays online!
    const server = new InMemoryContainerServer({ bridgeToken: 'ar_brg_global_guard' })
    const baseUrl = await server.start()
    cleanupFns.push(() => server.stop())

    const newDaemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        baseUrl,
        token: 'ar_brg_global_guard',
        agentId: 'watch-new-after-global',
        workDir: tmpDir,
        pollIntervalMs: 100,
      }),
      processPid: 44_444,
      drainPollIntervalMs: 30,
      logToStdout: false,
    })

    const runPromise = newDaemon.start()
    await sleep(160)
    expect(newDaemon.isDraining()).toBe(false)
    await newDaemon.stop()
    await runPromise
  })

  it('merges concurrent saveWatchState writes cleanly without clobbering or temp-file collision', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-state-concurrent-'))
    cleanupFns.push(() => rm(tmpDir, { recursive: true, force: true }))

    // 1. Overlapping saves across distinct projects + same project in parallel
    await Promise.all([
      saveWatchState(
        tmpDir,
        makeProjectState('proj_alpha', {
          frontdeskConversationId: 'conv_fd_alpha',
          lastHandledSeq: 5,
          turnCount: 2,
          transcriptCursors: { conv_fd_alpha: 10 },
          specialistConversations: { analyst: 'conv_analyst_1' },
        }),
      ),
      saveWatchState(
        tmpDir,
        makeProjectState('proj_alpha', {
          workerConversationId: 'conv_wk_alpha',
          lastHandledSeq: 8,
          workerTurnCount: 1,
          transcriptCursors: { conv_wk_alpha: 25, conv_fd_alpha: 7 },
          specialistConversations: { drafter: 'conv_drafter_1' },
        }),
      ),
      saveWatchState(
        tmpDir,
        makeProjectState('proj_beta', {
          frontdeskConversationId: 'conv_fd_beta',
          lastHandledSeq: 12,
          turnCount: 4,
        }),
      ),
      saveWatchState(
        tmpDir,
        makeProjectState('proj_gamma', {
          frontdeskConversationId: 'conv_fd_gamma',
          lastHandledSeq: 3,
          turnCount: 1,
        }),
      ),
    ])

    const alpha = await readWatchState(tmpDir, 'proj_alpha')
    const beta = await readWatchState(tmpDir, 'proj_beta')
    const gamma = await readWatchState(tmpDir, 'proj_gamma')

    expect(alpha).not.toBeNull()
    expect(alpha!.lastHandledSeq).toBe(8)
    expect(alpha!.turnCount).toBe(2)
    expect(alpha!.workerTurnCount).toBe(1)
    expect(alpha!.frontdeskConversationId).toBe('conv_fd_alpha')
    expect(alpha!.workerConversationId).toBe('conv_wk_alpha')
    expect(alpha!.transcriptCursors).toEqual({ conv_fd_alpha: 10, conv_wk_alpha: 25 })
    expect(alpha!.specialistConversations).toMatchObject({
      analyst: 'conv_analyst_1',
      drafter: 'conv_drafter_1',
    })

    expect(beta?.lastHandledSeq).toBe(12)
    expect(beta?.frontdeskConversationId).toBe('conv_fd_beta')
    expect(gamma?.lastHandledSeq).toBe(3)
    expect(gamma?.frontdeskConversationId).toBe('conv_fd_gamma')

    // Ensure zero stale `.tmp.` files remain in project sandbox directory
    const alphaDir = getProjectSandboxDir(tmpDir, 'proj_alpha')
    const alphaFiles = await readdir(alphaDir)
    expect(alphaFiles.filter((f) => f.includes('.tmp.'))).toEqual([])
  })

  it('logs watch_drain_timeout and terminates cleanly when an active run hangs past maxWaitMs', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-drain-timeout-'))
    cleanupFns.push(() => rm(tmpDir, { recursive: true, force: true }))

    const server = new InMemoryContainerServer({ bridgeToken: 'ar_brg_timeout_test' })
    const baseUrl = await server.start()
    cleanupFns.push(() => server.stop())

    const subject = 'cust_drain_timeout'
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Hung Project' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: 'Hang forever please' }),
    })

    const logs: string[] = []
    let turnStartedResolve!: () => void
    const turnStarted = new Promise<void>((resolve) => {
      turnStartedResolve = resolve
    })
    let abortedAtMs: number | null = null

    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        baseUrl,
        token: 'ar_brg_timeout_test',
        agentId: 'watch-timeout-agent',
        workDir: tmpDir,
      }),
      processPid: 55_555,
      logToStdout: false,
      onLog: (line) => logs.push(line),
      runnerExecutor: async (req) => {
        turnStartedResolve()
        await new Promise<void>((resolve) => {
          if (req.signal.aborted) {
            abortedAtMs = Date.now()
            resolve()
            return
          }
          req.signal.addEventListener(
            'abort',
            () => {
              abortedAtMs = Date.now()
              resolve()
            },
            { once: true },
          )
        })
        return {
          exitCode: 124,
          conversationId: null,
          durationMs: 150,
          timedOut: true,
          errorMessage: 'Aborted after drain timeout',
        }
      },
    })

    const startPromise = daemon.start()
    await turnStarted

    const drainRequestedAt = Date.now()
    await daemon.drain({ reason: 'stuck_turn_test', maxWaitMs: 150 })
    await startPromise

    expect(abortedAtMs).not.toBeNull()
    expect(abortedAtMs! - drainRequestedAt).toBeGreaterThanOrEqual(100)
    expect(logs.some((l) => l.includes('watch_drain_timeout'))).toBe(true)
    expect(logs.some((l) => l.includes('watch_stopped'))).toBe(true)
    expect(logs.some((l) => l.includes('watch_drained'))).toBe(false)
  })

  it('supports `watch --drain` CLI parsing and PID resolution without requiring bridge credentials', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-cli-drain-'))
    cleanupFns.push(() => rm(tmpDir, { recursive: true, force: true }))

    // 1. Parse without AR_BRIDGE_URL / AR_BRIDGE_TOKEN
    const parsed = parseCliArgs(
      ['watch', '--drain', '--work-dir', tmpDir, '--wait', '--timeout-ms', '2000'],
      {},
    )
    expect(parsed.mode).toBe('watch-drain')
    if (parsed.mode !== 'watch-drain') throw new Error('expected watch-drain mode')
    expect(parsed.config.workDir).toBe(path.resolve(tmpDir))
    expect(parsed.config.wait).toBe(true)
    expect(parsed.config.timeoutMs).toBe(2000)

    // 2. Resolve nodePid from watch.pid.json and wait until PID exits
    await writeFile(
      path.join(tmpDir, 'watch.pid.json'),
      JSON.stringify({ nodePid: 77_777, agentId: 'test-watch' }),
      'utf8',
    )

    let checks = 0
    const result = await executeWatchDrainCli(parsed.config, {
      pollIntervalMs: 20,
      isAliveFn: () => {
        checks += 1
        return checks < 3
      },
    })

    expect(result.drained).toBe(true)
    expect(result.signaled).toBe(true)
    expect(result.targetPid).toBe(77_777)
    expect(result.markerPath).toBe(getDrainMarkerPath(tmpDir, 77_777))
    expect(checks).toBe(3)

    const markerRaw = JSON.parse(await readFile(result.markerPath, 'utf8')) as {
      targetPid: number
      maxWaitMs: number
    }
    expect(markerRaw.targetPid).toBe(77_777)
    expect(markerRaw.maxWaitMs).toBe(2000)

    // 3. Timeout case when target PID stays alive
    const timeoutResult = await executeWatchDrainCli(
      { workDir: tmpDir, pid: 88_888, wait: true, timeoutMs: 60 },
      { pollIntervalMs: 20, isAliveFn: () => true },
    )
    expect(timeoutResult.drained).toBe(false)
    expect(timeoutResult.timedOut).toBe(true)
    expect(timeoutResult.targetPid).toBe(88_888)
  })
})
