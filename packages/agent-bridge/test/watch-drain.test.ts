import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient, BridgeHttpError } from '../src/client.ts'
import { executeWatchDrainCli, parseCliArgs } from '../src/cli.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import {
  AgyWarmFrontdeskPool,
  AgentWatchDaemon,
  clearDrainMarker,
  getDotDrainMarkerPath,
  getDrainMarkerPath,
  getGlobalDrainMarkerPath,
  listActiveDrainingProjects,
  readMatchingDrainMarker,
  readWatchState,
  saveWatchState,
  sleep,
  writeDrainMarker,
  writePromoteGate,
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

  it('boots Green in passive standby gate (Bridge + Store 200), holds 0 traffic until promoted, then immediately serves pending projects', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-standby-happy-'))
    cleanupFns.push(() => rm(tmpDir, { recursive: true, force: true }))

    const server = new InMemoryContainerServer({ bridgeToken: 'ar_brg_standby_happy' })
    const baseUrl = await server.start()
    cleanupFns.push(() => server.stop())

    const subject = 'cust_standby_1'
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Pending Before Promotion' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: 'Hello waiting customer' }),
    })

    const greenPid = 61_001
    const gatePath = path.join(tmpDir, 'watch-promote.nonce1.json')
    const logs: string[] = []
    const executed: string[] = []
    let storeHeartbeatHits = 0

    const mockFetch: typeof fetch = async (url, init) => {
      if (String(url).includes('/executors/heartbeat')) {
        storeHeartbeatHits += 1
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return fetch(url, init)
    }

    const greenClient = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_standby_happy',
      agentId: 'watch-green-standby',
      executorId: 'HOST-BG-01',
    })
    const greenExecutorStatuses: Array<string | undefined> = []
    greenClient.sendExecutorHeartbeat = async (input) => {
      greenExecutorStatuses.push(input.status)
      return {
        executorId: input.executorId,
        status: input.status ?? 'online',
        activeRuns: input.activeRuns ?? 0,
        maxConcurrent: input.maxConcurrent ?? 4,
        lastSeenAt: new Date().toISOString(),
      }
    }

    const greenDaemon = new AgentWatchDaemon({
      config: {
        ...makeWatchConfig({
          baseUrl,
          token: 'ar_brg_standby_happy',
          agentId: 'watch-green-standby',
          workDir: tmpDir,
          pollIntervalMs: 100,
        }),
        standbyGatePath: gatePath,
        standbyTimeoutMs: 10_000,
        storeApiUrl: 'https://store.example.test',
        storeProjectId: 'pj-standby-test',
        storeTelemetryToken: 'art_standby_secret_tok',
        executorNodeId: 'HOST-BG-01',
      },
      client: greenClient,
      fetchImpl: mockFetch,
      processPid: greenPid,
      logToStdout: false,
      onLog: (line) => logs.push(line),
      runnerExecutor: async (req) => {
        executed.push(req.project.id)
        return { exitCode: 0, conversationId: 'conv_green_1', durationMs: 10 }
      },
    })

    const startPromise = greenDaemon.start()

    // Wait for standby readiness + Store heartbeat 200 with greenPid
    await waitForCondition(
      () =>
        logs.some(
          (l) =>
            l.includes('watch_standby_ready') &&
            l.includes(`pid=${greenPid}`) &&
            l.includes('bridgeOk=true') &&
            l.includes('storeHeartbeatOk=true'),
        ) &&
        logs.some(
          (l) =>
            l.includes('store_heartbeat_ok') &&
            l.includes('status=200') &&
            l.includes(`pid=${greenPid}`),
        ),
      3_000,
    )

    // While gated: ZERO polls executed, ZERO SSE streams, ZERO claims, ZERO online heartbeats!
    await sleep(180)
    expect(executed).toEqual([])
    expect(greenDaemon.getActiveSseProjects()).toEqual([])
    expect(greenDaemon.isPlatformReplySseActive()).toBe(false)
    expect(storeHeartbeatHits).toBe(1)
    expect(greenExecutorStatuses).toEqual([])

    // Promote Green via atomic gate file -> immediately sends status='online' (P1-4 fix!) and serves pending project
    await writePromoteGate(gatePath, greenPid)

    await waitForCondition(
      () =>
        logs.some((l) => l.includes('watch_promoted') && l.includes(`pid=${greenPid}`)) &&
        greenExecutorStatuses.includes('online') &&
        executed.includes(project.id),
      3_000,
    )

    // Gate file consumed and removed cleanly
    const dirFiles = await readdir(tmpDir)
    expect(dirFiles).not.toContain('watch-promote.nonce1.json')

    await greenDaemon.stop()
    await startPromise
  })

  it('rolls back with 0ms Blue impact when Green fails Bridge 401 or Store 500 during standby', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-standby-rollback-'))
    cleanupFns.push(() => rm(tmpDir, { recursive: true, force: true }))

    const server = new InMemoryContainerServer({ bridgeToken: 'ar_brg_rollback_live' })
    const baseUrl = await server.start()
    cleanupFns.push(() => server.stop())

    const subject = 'cust_rollback_1'
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Blue Continuous Service' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const bluePid = 62_001
    await writeFile(
      path.join(tmpDir, 'watch.pid.json'),
      JSON.stringify({ nodePid: bluePid }),
      'utf8',
    )

    const blueExecuted: number[] = []
    const blueDaemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        baseUrl,
        token: 'ar_brg_rollback_live',
        agentId: 'watch-shared-rb',
        workDir: tmpDir,
        pollIntervalMs: 80,
      }),
      processPid: bluePid,
      isProcessAliveFn: (p) => p === bluePid,
      logToStdout: false,
      runnerExecutor: async (req) => {
        blueExecuted.push(req.lastEventSeq)
        return { exitCode: 0, conversationId: 'conv_blue_rb', durationMs: 5 }
      },
    })
    const bluePromise = blueDaemon.start()
    await waitForCondition(() => blueExecuted.length >= 1, 3_000)

    // Sub-case A: Green with invalid Bridge token fails 401 immediately without touching Blue
    const badAuthGreen = new AgentWatchDaemon({
      config: {
        ...makeWatchConfig({
          baseUrl,
          token: 'ar_brg_WRONG_TOKEN',
          agentId: 'watch-shared-rb',
          workDir: tmpDir,
        }),
        standbyGatePath: path.join(tmpDir, 'watch-promote.bad401.json'),
        standbyTimeoutMs: 500,
      },
      processPid: 62_002,
      isProcessAliveFn: (p) => p === bluePid,
      logToStdout: false,
    })
    await expect(badAuthGreen.start()).rejects.toThrow(BridgeHttpError)

    // Sub-case B: Green where Store heartbeat returns 500 logs storeHeartbeatOk=false & never logs store_heartbeat_ok 200, then times out cleanly without touching Blue
    const badStoreLogs: string[] = []
    const badStoreFetch: typeof fetch = async (url, init) => {
      if (String(url).includes('/executors/heartbeat')) {
        return new Response(JSON.stringify({ error: 'internal_error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return fetch(url, init)
    }
    const badStoreGreen = new AgentWatchDaemon({
      config: {
        ...makeWatchConfig({
          baseUrl,
          token: 'ar_brg_rollback_live',
          agentId: 'watch-shared-rb',
          workDir: tmpDir,
        }),
        standbyGatePath: path.join(tmpDir, 'watch-promote.bad500.json'),
        standbyTimeoutMs: 180,
        storeApiUrl: 'https://store.example.test',
        storeProjectId: 'pj-rb-test',
        storeTelemetryToken: 'art_rb_secret',
        executorNodeId: 'HOST-RB-01',
      },
      fetchImpl: badStoreFetch,
      processPid: 62_003,
      isProcessAliveFn: (p) => p === bluePid,
      logToStdout: false,
      onLog: (line) => badStoreLogs.push(line),
    })
    await badStoreGreen.start()
    expect(badStoreLogs.some((l) => l.includes('storeHeartbeatOk=false'))).toBe(true)
    expect(badStoreLogs.some((l) => l.includes('store_heartbeat_ok'))).toBe(false)
    expect(badStoreLogs.some((l) => l.includes('watch_standby_timeout') && l.includes('pid=62003'))).toBe(true)
    expect(badStoreLogs.some((l) => l.includes('watch_offline_heartbeat_skipped_peer_active'))).toBe(true)

    // Blue was NEVER interrupted and immediately serves a new customer message!
    expect(blueDaemon.isDraining()).toBe(false)
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: 'Follow-up after Green rollback' }),
    })
    await waitForCondition(() => blueExecuted.length >= 2, 3_000)

    await blueDaemon.stop()
    await bluePromise
  })

  it('tears down ALL SSE subscriptions (active project + idle project + platform reply) immediately upon entering drain', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-drain-sse-'))
    cleanupFns.push(() => rm(tmpDir, { recursive: true, force: true }))

    const server = new InMemoryContainerServer({ bridgeToken: 'ar_brg_sse_drain' })
    const baseUrl = await server.start()
    cleanupFns.push(() => server.stop())

    const subject = 'cust_sse_drain'
    const cA = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'SSE Project A Active' }),
    })
    const { project: projA } = (await cA.json()) as { project: { id: string } }
    const cB = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'SSE Project B Idle' }),
    })
    const { project: projB } = (await cB.json()) as { project: { id: string } }
    // Mark projB initialized & idle so projB has an open idle SSE while projA runs an active Frontdesk turn
    await saveWatchState(tmpDir, makeProjectState(projB.id, { lastHandledSeq: 0, initialized: true }))

    const client = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_sse_drain',
      agentId: 'watch-sse-drain',
      executorId: 'exec-sse-drain',
    })
    // Mock long-lived SSE streams that stay open until aborted
    client.streamEvents = async (_pid, opts) => {
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) return resolve()
        opts.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    }
    client.streamSignals = async (opts) => {
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) return resolve()
        opts.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    }

    let projAStarted!: () => void
    const projAStartedPromise = new Promise<void>((r) => {
      projAStarted = r
    })
    let releaseProjA!: () => void
    const releaseProjAPromise = new Promise<void>((r) => {
      releaseProjA = r
    })

    const daemon = new AgentWatchDaemon({
      config: {
        ...makeWatchConfig({
          baseUrl,
          token: 'ar_brg_sse_drain',
          agentId: 'watch-sse-drain',
          workDir: tmpDir,
          pollIntervalMs: 2_000,
        }),
        useSse: true,
      },
      client,
      processPid: 63_001,
      logToStdout: false,
      runnerExecutor: async (req) => {
        if (req.project.id === projA.id) {
          projAStarted()
          await releaseProjAPromise
        }
        return { exitCode: 0, conversationId: `conv_${req.project.id}`, durationMs: 20 }
      },
    })

    const startPromise = daemon.start()
    await projAStartedPromise
    await waitForCondition(
      () =>
        daemon.getActiveSseProjects().includes(projA.id) &&
        daemon.getActiveSseProjects().includes(projB.id) &&
        daemon.isPlatformReplySseActive(),
      3_000,
    )

    // Enter drain while projA is still running -> ALL SSEs close immediately!
    const drainPromise = daemon.drain({ reason: 'sse_teardown_test', maxWaitMs: 10_000 })
    await waitForCondition(
      () => daemon.getActiveSseProjects().length === 0 && !daemon.isPlatformReplySseActive(),
      2_000,
    )
    expect(daemon.getFrontdeskActiveRuns()).toEqual([projA.id])

    releaseProjA()
    await drainPromise
    await startPromise
  })

  it('evicts idle warm frontdesk sessions immediately via closeIdleSessions() while keeping active turns running', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-warm-evict-'))
    cleanupFns.push(() => rm(tmpDir, { recursive: true, force: true }))

    // Tiny mock warm stream-json process script
    const mockAgyScript = path.join(tmpDir, 'mock-warm-agy.mjs')
    await writeFile(
      mockAgyScript,
      [
        `import readline from 'node:readline'`,
        `const rl = readline.createInterface({ input: process.stdin })`,
        `rl.on('line', (line) => {`,
        `  const delay = line.includes('SLOW_TURN') ? 220 : 10`,
        `  setTimeout(() => {`,
        `    process.stdout.write(JSON.stringify({ event: 'result', status: 'SUCCESS', conversation_id: 'conv_warm_ok', response: 'ok' }) + '\\n')`,
        `  }, delay)`,
        `})`,
      ].join('\n'),
      'utf8',
    )

    const pool = new AgyWarmFrontdeskPool({
      config: {
        ...makeWatchConfig({
          baseUrl: 'http://127.0.0.1:1',
          token: 'tok',
          agentId: 'a',
          workDir: tmpDir,
        }),
        runner: 'agy',
        agyBin: process.execPath,
        agySkipPermissions: false,
      },
      idleTtlMs: 60_000,
    })
    cleanupFns.push(() => pool.closeAllAndWait())

    // Inject mock sessions directly via a lightweight helper shim: test real closeIdleSessions semantics
    const makeReq = (projectId: string, promptText: string): RunnerTurnRequest => ({
      project: {
        id: projectId,
        containerId: 'c1',
        subject: 's1',
        title: projectId,
        kind: 'space',
        status: 'in_progress',
        workflowMode: 'direct',
        uploadUnlocked: true,
        paymentStatus: 'waived',
        studioStatus: null,
        usageSummary: null,
        currentStageId: null,
        intakeData: {},
        mountedVaultProfileId: null,
        claimedBy: null,
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      sandboxDir: tmpDir,
      promptFile: path.join(tmpDir, `${projectId}.md`),
      promptText,
      conversationId: null,
      reason: 'customer_events',
      lane: 'frontdesk',
      newCustomerEvents: [],
      lastEventSeq: 1,
      signal: new AbortController().signal,
    })

    // Test closeIdleSessions by spawning 2 real child processes via node directly through the private sessions map
    const { spawn } = await import('node:child_process')
    const { StringDecoder } = await import('node:string_decoder')
    const childIdle = spawn(process.execPath, [mockAgyScript], { stdio: ['pipe', 'pipe', 'pipe'] })
    const childActive = spawn(process.execPath, [mockAgyScript], { stdio: ['pipe', 'pipe', 'pipe'] })

    const sessions = (pool as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions
    sessions.set('prj_idle_b', {
      projectId: 'prj_idle_b',
      sandboxDir: tmpDir,
      model: undefined,
      isolationProfileId: undefined,
      strictIsolation: false,
      child: childIdle,
      conversationId: 'conv_b',
      buffer: '',
      stdoutDecoder: new StringDecoder('utf8'),
      stderrBuffer: '',
      idleTimer: null,
      closed: false,
      activeTurn: null,
    })
    sessions.set('prj_active_a', {
      projectId: 'prj_active_a',
      sandboxDir: tmpDir,
      model: undefined,
      isolationProfileId: undefined,
      strictIsolation: false,
      child: childActive,
      conversationId: 'conv_a',
      buffer: '',
      stdoutDecoder: new StringDecoder('utf8'),
      stderrBuffer: '',
      idleTimer: null,
      closed: false,
      activeTurn: {
        startedAt: Date.now(),
        resolve: () => {},
        cleanup: () => {},
      },
    })

    expect(pool.getWarmProjectIds().sort()).toEqual(['prj_active_a', 'prj_idle_b'])
    const closedCount = pool.closeIdleSessions(new Set(['prj_active_a']))
    expect(closedCount).toBe(1)
    expect(pool.getWarmProjectIds()).toEqual(['prj_active_a'])
    expect(makeReq('prj_active_a', 'SLOW_TURN').project.id).toBe('prj_active_a')

    // Cleanly close remaining mock child
    childActive.kill('SIGTERM')
    await pool.closeAllAndWait()
  })

  it('defers platform.agent_reply wakeups on Green while Blue drains project, then delivers once Blue releases without drop or double-run', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-plat-handover-'))
    cleanupFns.push(() => rm(tmpDir, { recursive: true, force: true }))

    const server = new InMemoryContainerServer({ bridgeToken: 'ar_brg_plat_handover' })
    const baseUrl = await server.start()
    cleanupFns.push(() => server.stop())

    const subject = 'cust_plat_handover'
    const cA = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Platform Reply Handover A' }),
    })
    const { project: projA } = (await cA.json()) as { project: { id: string } }

    const bluePid = 64_001
    const greenPid = 64_002
    let blueAlive = true

    // Simulate Blue actively draining projA
    const blueMarker = await writeDrainMarker(tmpDir, {
      targetPid: bluePid,
      reason: 'blue_green_swap',
      maxWaitMs: 60_000,
      acknowledgedAt: new Date().toISOString(),
      activeProjectIds: [projA.id],
    })

    // Seed durable project state so Green sees projA as initialized with seq=0
    await saveWatchState(
      tmpDir,
      makeProjectState(projA.id, { lastHandledSeq: 0, initialized: true }),
    )

    const greenLogs: string[] = []
    const greenRuns: Array<{ projectId: string; reason: string }> = []
    const greenDaemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        baseUrl,
        token: 'ar_brg_plat_handover',
        agentId: 'watch-shared-plat',
        workDir: tmpDir,
      }),
      processPid: greenPid,
      isProcessAliveFn: (p) => (p === bluePid ? blueAlive : p === greenPid),
      logToStdout: false,
      onLog: (l) => greenLogs.push(l),
      runnerExecutor: async (req) => {
        greenRuns.push({ projectId: req.project.id, reason: req.reason })
        return { exitCode: 0, conversationId: 'conv_plat_green', durationMs: 10 }
      },
    })
    cleanupFns.push(() => greenDaemon.stop())

    // Green receives a `when_idle` platform.agent_reply while Blue is still draining projA
    const res = await greenDaemon.handleIncomingPlatformReplySignal({
      seq: 7,
      id: 'sig_plat_7',
      topic: 'platform.agent_reply',
      severity: 'medium',
      source: 'system',
      status: 'pending',
      projectId: projA.id,
      threadId: 'thr_7',
      subject: 'Platform Ops reply',
      actorRole: 'platform_agent',
      actorId: 'platform-ops',
      title: 'Platform Ops reply',
      summary: '已为客户修复导出权限，可通知客户重试。',
      untrustedTelemetry: true,
      scrubApplied: false,
      idempotencyKey: 'reply_sig:msg_7',
      ackedBy: null,
      ackedAt: null,
      resolvedBy: null,
      resolvedAt: null,
      ackNote: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      payload: {
        projectId: projA.id,
        threadId: 'thr_7',
        messageId: 'msg_7',
        body: '已为客户修复导出权限，可通知客户重试。',
        audience: 'agent_only',
        deliveryPolicy: {
          notifyCustomer: 'when_idle',
          expectAgentReply: false,
          maxAutoHops: 3,
        },
        hopCount: 1,
      },
    })

    expect(res.status).toBe('deferred_draining_peer')
    expect(greenDaemon.getPlatformReplyCursor()).toBe(7)
    expect(greenLogs.some((l) => l.includes('platform_reply_deferred_draining_peer'))).toBe(true)
    expect(greenRuns).toEqual([])

    // Now Blue finishes projA and removes its drain marker
    blueAlive = false
    await clearDrainMarker(blueMarker)

    // Green's next poll immediately picks up the durably queued inbox reply and delivers it!
    await greenDaemon.pollOnce({ waitForRuns: true })
    expect(greenRuns).toEqual([{ projectId: projA.id, reason: 'platform_reply' }])
  })

  it('skips terminal offline heartbeat when promoted Green owns watch.pid.json, cleans stale PID-reuse markers, supports .ar-watch-drain.<pid> dotfile alias, enforces staleness TTL, stops non-active heartbeats, and parses CLI standby flags', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-hardening-'))
    cleanupFns.push(() => rm(tmpDir, { recursive: true, force: true }))

    // 1. Staleness TTL bound ignores expired peer marker even if OS recycled PID to another live process
    const expiredMarkerPath = await writeDrainMarker(tmpDir, {
      targetPid: 99_999,
      reason: 'crashed_blue',
      maxWaitMs: 60_000,
      requestedAtMs: Date.now() - 2_000_000,
      acknowledgedAt: new Date(Date.now() - 2_000_000).toISOString(),
      activeProjectIds: ['prj_stuck_forever'],
    })
    const activePeers = await listActiveDrainingProjects(tmpDir, 12_345, () => true, Date.now())
    expect(activePeers.has('prj_stuck_forever')).toBe(false)
    await clearDrainMarker(expiredMarkerPath)

    // 2. CLI parses --standby-gate and --standby-timeout-ms from both flags and env vars
    const fromFlags = parseCliArgs(
      [
        'watch',
        '--url',
        'https://bridge.example.test',
        '--token',
        'ar_brg_cli_test',
        '--standby-gate',
        path.join(tmpDir, 'gate.json'),
        '--standby-timeout-ms',
        '12345',
      ],
      {},
    )
    expect(fromFlags.mode).toBe('watch')
    if (fromFlags.mode === 'watch') {
      expect(fromFlags.config.standbyGatePath).toBe(path.resolve(path.join(tmpDir, 'gate.json')))
      expect(fromFlags.config.standbyTimeoutMs).toBe(12_345)
    }

    const fromEnv = parseCliArgs(['watch'], {
      AR_BRIDGE_URL: 'https://bridge.example.test',
      AR_BRIDGE_TOKEN: 'ar_brg_cli_test',
      AR_WATCH_STANDBY_GATE: path.join(tmpDir, 'env-gate.json'),
      AR_WATCH_STANDBY_TIMEOUT_MS: '25000',
    })
    expect(fromEnv.mode).toBe('watch')
    if (fromEnv.mode === 'watch') {
      expect(fromEnv.config.standbyGatePath).toBe(path.resolve(path.join(tmpDir, 'env-gate.json')))
      expect(fromEnv.config.standbyTimeoutMs).toBe(25_000)
    }

    // 3. Stale own per-PID markers (Windows PID reuse) cleaned on start(), dotfile alias triggers drain,
    //    non-active project heartbeats stop immediately, and peer-owned watch.pid.json skips offline clobber!
    const server = new InMemoryContainerServer({ bridgeToken: 'ar_brg_hardening' })
    const baseUrl = await server.start()
    cleanupFns.push(() => server.stop())

    const subject = 'cust_hardening'
    const cA = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Hardening Active A' }),
    })
    const { project: projA } = (await cA.json()) as { project: { id: string } }

    const bluePid = 65_001
    const greenPid = 65_002

    // Pre-create stale markers from a dead earlier process that had the same PID
    await writeDrainMarker(tmpDir, {
      targetPid: bluePid,
      requestedAtMs: Date.now() - 30_000,
      reason: 'stale_crashed_proc',
    })
    const dotAliasPath = getDotDrainMarkerPath(tmpDir, bluePid)
    await writeFile(
      dotAliasPath,
      JSON.stringify({
        version: 1,
        targetPid: bluePid,
        requestedAtMs: Date.now() - 30_000,
        reason: 'stale_dot',
      }),
      'utf8',
    )

    const client = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_hardening',
      agentId: 'watch-hardening',
      executorId: 'exec-shared-hardening',
    })
    const hbStatuses: Array<string | undefined> = []
    client.sendExecutorHeartbeat = async (input) => {
      hbStatuses.push(input.status)
      return {
        executorId: input.executorId,
        status: input.status ?? 'online',
        activeRuns: input.activeRuns ?? 0,
        maxConcurrent: input.maxConcurrent ?? 4,
        lastSeenAt: new Date().toISOString(),
      }
    }

    const { HeartbeatManager } = await import('../src/heartbeat.ts')
    const heartbeats = new HeartbeatManager(client)
    // Pre-register an idle leftover heartbeat for prj_idle_other
    heartbeats.start('prj_idle_other', 120, new Date(Date.now() + 120_000).toISOString())

    const logs: string[] = []
    let turnStarted!: () => void
    const turnStartedPromise = new Promise<void>((r) => {
      turnStarted = r
    })
    let releaseTurn!: () => void
    const releaseTurnPromise = new Promise<void>((r) => {
      releaseTurn = r
    })

    const blueDaemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        baseUrl,
        token: 'ar_brg_hardening',
        agentId: 'watch-hardening',
        workDir: tmpDir,
        pollIntervalMs: 2_000,
      }),
      client,
      heartbeats,
      processPid: bluePid,
      drainPollIntervalMs: 30,
      isProcessAliveFn: (p) => p === bluePid || p === greenPid,
      logToStdout: false,
      onLog: (l) => logs.push(l),
      runnerExecutor: async () => {
        turnStarted()
        await releaseTurnPromise
        return { exitCode: 0, conversationId: 'conv_hardening_a', durationMs: 25 }
      },
    })

    const blueRun = blueDaemon.start()
    await turnStartedPromise

    // Stale markers were removed on startup and Blue stayed healthy (not draining)
    expect(logs.some((l) => l.includes('watch_stale_drain_marker_removed') && l.includes(`pid=${bluePid}`))).toBe(true)
    expect(logs.some((l) => l.includes('watch_started') && l.includes(`pid=${bluePid}`))).toBe(true)
    expect(blueDaemon.isDraining()).toBe(false)

    // Switch watch.pid.json ownership to live Green, then trigger Blue drain via empty dotfile `.ar-watch-drain.<bluePid>`
    await writeFile(
      path.join(tmpDir, 'watch.pid.json'),
      JSON.stringify({ nodePid: greenPid }),
      'utf8',
    )
    await writeFile(dotAliasPath, '', 'utf8')

    // Blue detects dotfile alias, mirrors activeProjectIds into canonical watch-drain.<pid>.json,
    // and immediately stops non-active project heartbeat (`prj_idle_other`) while keeping active `projA`!
    const canonicalMarkerPath = getDrainMarkerPath(tmpDir, bluePid)
    await waitForCondition(async () => {
      if (!blueDaemon.isDraining()) return false
      try {
        const raw = JSON.parse(await readFile(canonicalMarkerPath, 'utf8')) as {
          acknowledgedAt?: string
          activeProjectIds?: string[]
        }
        return Boolean(raw.acknowledgedAt && raw.activeProjectIds?.includes(projA.id))
      } catch {
        return false
      }
    }, 2_000)

    expect(heartbeats.list().some((l) => l.projectId === 'prj_idle_other')).toBe(false)
    expect(heartbeats.list().some((l) => l.projectId === projA.id)).toBe(true)
    expect(
      logs.some(
        (l) =>
          l.includes('watch_draining') &&
          l.includes(`pid=${bluePid}`) &&
          l.includes('activeFrontdesk=1') &&
          l.includes('activeWorkers=0'),
      ),
    ).toBe(true)

    releaseTurn()
    await blueRun

    // Both dotfile alias AND canonical per-PID marker removed cleanly
    const remaining = await readdir(tmpDir)
    expect(remaining).not.toContain(`.ar-watch-drain.${bluePid}`)
    expect(remaining).not.toContain(`watch-drain.${bluePid}.json`)

    // Blue logged watch_drained with pid & drainedMs AND skipped offline heartbeat clobber!
    expect(
      logs.some(
        (l) =>
          l.includes('watch_drained') &&
          l.includes(`pid=${bluePid}`) &&
          l.includes('drainedMs='),
      ),
    ).toBe(true)
    expect(
      logs.some(
        (l) =>
          l.includes('watch_offline_heartbeat_skipped_peer_active') &&
          l.includes(`pid=${bluePid}`),
      ),
    ).toBe(true)
    expect(hbStatuses).toContain('draining')
    expect(hbStatuses).not.toContain('offline')
  })
})
