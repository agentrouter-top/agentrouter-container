import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BID_DELIVERY_RECIPE_V1,
  ReportProjectUsageRequestSchema,
  type ProjectUsageSummary,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient, BridgeHttpError } from '../client.ts'
import { InMemoryContainerServer } from '../mock-server.ts'
import { getProjectSandboxDir } from '../sandbox.ts'
import {
  MAX_SAFE_CONVERSATION_ID_LENGTH,
  MAX_USAGE_MODEL_LENGTH,
  MAX_USAGE_ROLE_LENGTH,
  MAX_USAGE_TYPE_NAME_LENGTH,
  collectAgySubagentTreeUsage,
  extractAgyTranscriptSteps,
  getAgyTranscriptPath,
  isSafeConversationId,
} from '../subagent-tree.ts'
import {
  AgentWatchDaemon,
  buildChunkedAgyUsagePayloads,
  clearDrainMarker,
  getDrainMarkerPath,
  readPendingUsageEntries,
  readWatchState,
  writeDrainMarker,
  writePendingUsageEntriesAtomic,
  writeWatchStateAtomic,
  type WatchConfig,
} from '../watch.ts'

function makeRedteamWatchConfig(overrides: Partial<WatchConfig> = {}): WatchConfig {
  return {
    url: 'http://127.0.0.1:1',
    token: 'ar_brg_rt_usage_secret',
    agentId: 'rt-usage-agent',
    workDir: os.tmpdir(),
    mode: 'dual',
    runner: 'agy',
    pollIntervalMs: 5_000,
    runTimeoutMs: 30_000,
    leaseTtlSeconds: 180,
    once: false,
    useSse: false,
    useServer: true,
    agySkipPermissions: true,
    agyNoServer: false,
    maxConcurrentRuns: 2,
    maxConcurrentFrontdesk: 2,
    maxConcurrentWorkers: 2,
    smartStartupSeed: false,
    logFile: '',
    ...overrides,
  }
}

function makeMeteredServer(bridgeToken: string) {
  return new InMemoryContainerServer({
    bridgeToken,
    container: {
      ...BID_DELIVERY_RECIPE_V1,
      pricingPolicy: {
        ...BID_DELIVERY_RECIPE_V1.pricingPolicy!,
        usageQuota: {
          enabled: true,
          includedTokensPerProject: 100_000_000,
          warnAtPercent: 90,
          overageMode: 'warn_only',
          cacheReadWeightBps: 1000,
          outputWeightBps: 10_000,
          overageUnitTokens: 10_000,
          overageCreditsPerUnit: 0,
          waiveFlatRevisionFeeInOverage: true,
        },
      },
    },
  })
}

async function fetchUsageSummary(
  baseUrl: string,
  projectId: string,
  subject: string,
): Promise<ProjectUsageSummary> {
  const res = await fetch(`${baseUrl}/api/container/v1/projects/${projectId}/usage`, {
    headers: { 'X-Subject': subject },
  })
  const data = (await res.json()) as { usageSummary: ProjectUsageSummary }
  return data.usageSummary
}

describe('Round-2 Red-Team Regressions (#1029 / #1030: P0-1, P1-1, P1-2, P1-3, P2-1, P2-2)', () => {
  const cleanups: Array<() => Promise<void>> = []
  const origAppDataDir = process.env.AGY_APP_DATA_DIR

  afterEach(async () => {
    if (origAppDataDir === undefined) {
      delete process.env.AGY_APP_DATA_DIR
    } else {
      process.env.AGY_APP_DATA_DIR = origAppDataDir
    }
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('P0-1: flushDirtyUsageReports breaks strictly FIFO on Chunk-1 transient 503 so Chunk 2 never advances server watermark past failed Chunk 1', async () => {
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-rt-p0-app-'))
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-rt-p0-work-'))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }))
    cleanups.push(() => rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }))
    process.env.AGY_APP_DATA_DIR = tmpAppDir

    const convId = 'conv-p0-fifo-620'
    const tPath = getAgyTranscriptPath(convId, { AGY_APP_DATA_DIR: tmpAppDir })
    await mkdir(path.dirname(tPath), { recursive: true })

    let expectedIn = 0
    let expectedCr = 0
    let expectedOut = 0
    const lines: string[] = []
    for (let i = 0; i < 620; i += 1) {
      const inTok = 100 + i
      const crTok = 200
      const outTok = 10
      expectedIn += inTok
      expectedCr += crTok
      expectedOut += outTok
      lines.push(
        JSON.stringify({
          step_index: i,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-neon-high',
          input_tokens: inTok,
          cache_read_tokens: crTok,
          output_tokens: outTok,
        }),
      )
    }
    await writeFile(tPath, `${lines.join('\n')}\n`, 'utf8')

    const secret = 'ar_brg_rt_p0_tok'
    const subject = 'sub_rt_p0'
    const server = makeMeteredServer(secret)
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'P0 FIFO Chunk Flush Test' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    await writeWatchStateAtomic(workDir, {
      version: 1,
      projectId: project.id,
      runner: 'agy',
      conversationId: convId,
      frontdeskConversationId: convId,
      workerConversationId: null,
      specialistConversations: {},
      lastHandledSeq: 1,
      initialized: true,
      lastRunAt: new Date().toISOString(),
      lastRunStatus: 'ok',
      lastError: null,
      turnCount: 1,
      workerTurnCount: 0,
      lastWorkerRunAt: null,
      lastWorkerStatus: null,
      lastWorkerError: null,
      transcriptCursors: { [convId]: -1 },
    })

    const sentKeys: string[] = []
    let failChunk1Count = 2 // Fail Chunk 1 BOTH inside submitUsageEntries AND on next poll inside flushDirtyUsageReports!
    const client = new AgentBridgeClient({ baseUrl, token: secret, agentId: 'rt-p0-agent' })
    const origReport = client.reportUsage.bind(client)
    client.reportUsage = async (pid, req) => {
      sentKeys.push(req.idempotencyKey)
      if (req.idempotencyKey.endsWith(':250-499') && failChunk1Count > 0) {
        failChunk1Count -= 1
        throw new BridgeHttpError(503, 'upstream_unavailable', 'Simulated transient 503 on Chunk 1')
      }
      return origReport(pid, req)
    }

    const daemon = new AgentWatchDaemon({
      config: makeRedteamWatchConfig({ url: baseUrl, token: secret, workDir }),
      client,
      logToStdout: false,
    })
    cleanups.push(() => daemon.stop())

    // Poll 1: Chunk 0 (0-249) succeeds; Chunk 1 (250-499) fails 503 inside submitUsageEntries -> queues [Chunk 1, Chunk 2]
    await daemon.pollOnce({ waitForRuns: true })
    expect((await readWatchState(workDir, project.id))?.transcriptCursors[convId]).toBe(249)
    expect(sentKeys.some((k) => k.endsWith(':500-619'))).toBe(false)

    // Poll 2: flushDirtyUsageReports retries Chunk 1 -> fails 503 AGAIN -> MUST break FIFO and NOT send Chunk 2!
    // (Note pollOnce runs flushDirtyUsageReports twice if pre-list + post-hydrate; failChunk1Count=2 triggers on pre-list,
    // so let's keep failChunk1Count >= 2 across both flushes in Poll 2 to verify zero Chunk 2 send during Poll 2!)
    failChunk1Count = 2
    await daemon.pollOnce({ waitForRuns: true })
    expect((await readWatchState(workDir, project.id))?.transcriptCursors[convId]).toBe(249)
    expect(sentKeys.some((k) => k.endsWith(':500-619'))).toBe(false)

    // Poll 3: 503 clears -> Chunk 1 (250-499) then Chunk 2 (500-619) flush in strict FIFO order -> 0 steps lost!
    failChunk1Count = 0
    await daemon.pollOnce({ waitForRuns: true })
    expect((await readWatchState(workDir, project.id))?.transcriptCursors[convId]).toBe(619)

    const summary = await fetchUsageSummary(baseUrl, project.id, subject)
    expect(summary.inputTokens).toBe(expectedIn)
    expect(summary.cacheReadTokens).toBe(expectedCr)
    expect(summary.outputTokens).toBe(expectedOut)
  })

  it('P1-1: skips draining Blue projects on Green hydration/flush without locking out later Blue .ar-pending-usage.json, and serializes concurrent flush vs enqueue via mutex', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-rt-p1-bg-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }))

    const secret = 'ar_brg_rt_p1_tok'
    const subject = 'sub_rt_p1'
    const server = makeMeteredServer(secret)
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Blue/Green Pending Usage Handoff' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }
    const sandboxDir = getProjectSandboxDir(workDir, project.id)

    // Part A: Blue PID 424242 holds active drain marker for `project.id`; initially NO `.ar-pending-usage.json` exists yet!
    const bluePid = 424242
    await writeDrainMarker(workDir, {
      targetPid: bluePid,
      reason: 'blue_green_swap',
      maxWaitMs: 60_000,
      acknowledgedAt: new Date().toISOString(),
      activeProjectIds: [project.id],
    })

    const greenClient = new AgentBridgeClient({ baseUrl, token: secret, agentId: 'green-watch' })
    const greenDaemon = new AgentWatchDaemon({
      config: makeRedteamWatchConfig({ url: baseUrl, token: secret, workDir, runner: 'claude' }),
      client: greenClient,
      processPid: 555555,
      isProcessAliveFn: (pid) => pid === bluePid,
      logToStdout: false,
    })
    cleanups.push(() => greenDaemon.stop())

    // Green poll 1 while Blue is still draining: MUST skip `project.id` cleanly without locking `loadedPendingUsageProjects`!
    const poll1 = await greenDaemon.pollOnce({ waitForRuns: true })
    expect(poll1.skippedInFlight).toContain(project.id)

    // Blue fails its final flush transiently, writes `.ar-pending-usage.json`, clears its drain marker, and exits!
    await writePendingUsageEntriesAtomic(sandboxDir, [
      {
        payload: {
          idempotencyKey: `blue-fallback-${project.id}-1`,
          lane: 'worker',
          runner: 'claude',
          turnCount: 1,
          inputTokens: 2500,
          cacheReadTokens: 5000,
          outputTokens: 300,
        },
        conversationId: 'conv-blue-1',
        maxStepIndex: null,
        nextCursors: null,
        durableFallback: true,
      },
    ])
    await clearDrainMarker(getDrainMarkerPath(workDir, bluePid))

    // Green poll 2 after Blue exits: MUST hydrate Blue's newly-written `.ar-pending-usage.json` and bill it!
    await greenDaemon.pollOnce({ waitForRuns: true })
    const sumAfterHandoff = await fetchUsageSummary(baseUrl, project.id, subject)
    expect(sumAfterHandoff.inputTokens).toBe(2500)
    expect(sumAfterHandoff.cacheReadTokens).toBe(5000)
    expect(sumAfterHandoff.outputTokens).toBe(300)
    expect(await readPendingUsageEntries(sandboxDir)).toEqual([])

    // Part B: In-process concurrent flush vs deferral enqueue mutex — entry 2 enqueued while entry 1 is mid-flush MUST NOT be clobbered!
    let releaseEntry1!: () => void
    const entry1Gate = new Promise<void>((resolve) => {
      releaseEntry1 = resolve
    })
    let entry1InFlightResolve!: () => void
    const entry1InFlight = new Promise<void>((resolve) => {
      entry1InFlightResolve = resolve
    })

    const origGreenReport = greenClient.reportUsage.bind(greenClient)
    greenClient.reportUsage = async (pid, req) => {
      if (req.idempotencyKey === `mutex-e1-${project.id}`) {
        entry1InFlightResolve()
        await entry1Gate
      }
      return origGreenReport(pid, req)
    }

    const internal = greenDaemon as unknown as {
      enqueueAndPersistDirtyUsageReports: (pid: string, entries: unknown[]) => Promise<void>
      flushDirtyUsageReports: (draining?: ReadonlySet<string>) => Promise<void>
    }
    await internal.enqueueAndPersistDirtyUsageReports(project.id, [
      {
        payload: {
          idempotencyKey: `mutex-e1-${project.id}`,
          lane: 'worker',
          runner: 'claude',
          turnCount: 1,
          inputTokens: 1000,
          cacheReadTokens: 0,
          outputTokens: 100,
        },
        conversationId: null,
        maxStepIndex: null,
        nextCursors: null,
        durableFallback: true,
      },
    ])

    const flushPromise = internal.flushDirtyUsageReports(new Set())
    await entry1InFlight

    // Concurrent deferral arrives while flush of entry 1 is awaiting HTTP response!
    const enqueuePromise = internal.enqueueAndPersistDirtyUsageReports(project.id, [
      {
        payload: {
          idempotencyKey: `mutex-e2-${project.id}`,
          lane: 'worker',
          runner: 'claude',
          turnCount: 1,
          inputTokens: 2000,
          cacheReadTokens: 0,
          outputTokens: 200,
        },
        conversationId: null,
        maxStepIndex: null,
        nextCursors: null,
        durableFallback: true,
      },
    ])

    releaseEntry1()
    await Promise.all([flushPromise, enqueuePromise])

    // Entry 2 MUST still be durably present on disk (never unlinked by entry 1's finishing flush!)
    const pendingMid = await readPendingUsageEntries(sandboxDir)
    expect(pendingMid.map((e) => e.payload.idempotencyKey)).toEqual([`mutex-e2-${project.id}`])

    await internal.flushDirtyUsageReports(new Set())
    expect(await readPendingUsageEntries(sandboxDir)).toEqual([])
    const finalSum = await fetchUsageSummary(baseUrl, project.id, subject)
    expect(finalSum.inputTokens).toBe(2500 + 1000 + 2000)
    expect(finalSum.outputTokens).toBe(300 + 100 + 200)
  })

  it('P1-3: enforces strict conversationId validation, clamps >120-char role/typeName & >128-char model, and drops permanent HTTP 400/422 poison pills without deadlocking catch-up', async () => {
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-rt-p1-3-app-'))
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-rt-p1-3-work-'))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }))
    cleanups.push(() => rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }))
    process.env.AGY_APP_DATA_DIR = tmpAppDir

    // Strict conversationId checks
    expect(isSafeConversationId('14fed76c-b66f-431c-9e68-71c3c1ab0c48')).toBe(true)
    expect(isSafeConversationId('a'.repeat(MAX_SAFE_CONVERSATION_ID_LENGTH))).toBe(true)
    expect(isSafeConversationId('a'.repeat(MAX_SAFE_CONVERSATION_ID_LENGTH + 1))).toBe(false)
    expect(isSafeConversationId('bad id with spaces')).toBe(false)
    expect(isSafeConversationId('bad:colon')).toBe(false)
    expect(isSafeConversationId('../../etc/passwd')).toBe(false)

    // Oversized >120-char role/typeName & >128-char model MUST clamp cleanly and validate against schema!
    const rootId = 'conv-clamp-root'
    const childId = 'conv-clamp-child'
    const longRole = 'R'.repeat(260)
    const longType = 'T'.repeat(260)
    const longModel = 'M'.repeat(260)

    const rootPath = getAgyTranscriptPath(rootId, { AGY_APP_DATA_DIR: tmpAppDir })
    const childPath = getAgyTranscriptPath(childId, { AGY_APP_DATA_DIR: tmpAppDir })
    await mkdir(path.dirname(rootPath), { recursive: true })
    await mkdir(path.dirname(childPath), { recursive: true })
    await writeFile(
      rootPath,
      [
        {
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: longModel,
          input_tokens: 500,
          output_tokens: 50,
          tool_calls: [
            {
              name: 'invoke_subagent',
              args: { Role: JSON.stringify(longRole), TypeName: JSON.stringify(longType) },
            },
          ],
        },
        {
          step_index: 1,
          type: 'GENERIC',
          status: 'DONE',
          content: `Created the following subagent:\n{"conversationId":"${childId}"}\nok`,
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8',
    )
    await writeFile(
      childPath,
      `${JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', model: longModel, input_tokens: 300, output_tokens: 30 })}\n`,
      'utf8',
    )

    const tree = await collectAgySubagentTreeUsage({
      projectId: 'prj_clamp',
      rootConversationId: rootId,
      cursors: {},
      env: { AGY_APP_DATA_DIR: tmpAppDir },
      retryDelaysMs: [0],
      rootRole: longRole,
      rootTypeName: longType,
      rootModel: longModel,
    })
    const chunks = buildChunkedAgyUsagePayloads({
      projectId: 'prj_clamp',
      rootConversationId: rootId,
      lane: 'frontdesk',
      model: longModel,
      turnCount: 1,
      treeResult: tree,
    })
    expect(chunks).toHaveLength(1)
    expect(() => ReportProjectUsageRequestSchema.parse(chunks[0]!.payload)).not.toThrow()
    expect(chunks[0]!.payload.model!.length).toBeLessThanOrEqual(MAX_USAGE_MODEL_LENGTH)
    for (const c of chunks[0]!.payload.conversationSteps!) {
      expect((c.role ?? '').length).toBeLessThanOrEqual(MAX_USAGE_ROLE_LENGTH)
      expect((c.typeName ?? '').length).toBeLessThanOrEqual(MAX_USAGE_TYPE_NAME_LENGTH)
      expect((c.model ?? '').length).toBeLessThanOrEqual(MAX_USAGE_MODEL_LENGTH)
    }

    // Permanent 400 poison pill in `.ar-pending-usage.json` MUST be dropped loudly and NOT deadlock idle catch-up!
    const secret = 'ar_brg_rt_poison'
    const subject = 'sub_rt_poison'
    const server = makeMeteredServer(secret)
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Poison Pill 400 Recovery' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }
    const sandboxDir = getProjectSandboxDir(workDir, project.id)

    await writeWatchStateAtomic(workDir, {
      version: 1,
      projectId: project.id,
      runner: 'agy',
      conversationId: rootId,
      frontdeskConversationId: rootId,
      workerConversationId: null,
      specialistConversations: {},
      lastHandledSeq: 1,
      initialized: true,
      lastRunAt: new Date().toISOString(),
      lastRunStatus: 'ok',
      lastError: null,
      turnCount: 1,
      workerTurnCount: 0,
      lastWorkerRunAt: null,
      lastWorkerStatus: null,
      lastWorkerError: null,
      transcriptCursors: { [rootId]: -1 },
    })

    // Seed a malformed 400 poison-pill entry in `.ar-pending-usage.json`
    await writePendingUsageEntriesAtomic(sandboxDir, [
      {
        payload: {
          idempotencyKey: 'poison-400-key',
          lane: 'frontdesk',
          runner: 'agy',
          turnCount: 1,
          inputTokens: -999 as unknown as number,
        },
        conversationId: rootId,
        maxStepIndex: null,
        nextCursors: null,
        durableFallback: true,
      },
    ])

    const logs: string[] = []
    const daemon = new AgentWatchDaemon({
      config: makeRedteamWatchConfig({ url: baseUrl, token: secret, workDir }),
      client: new AgentBridgeClient({ baseUrl, token: secret, agentId: 'poison-agent' }),
      logToStdout: false,
      onLog: (line) => logs.push(line),
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })

    // Poison pill was logged as ERROR and dropped; idle catch-up proceeded immediately and billed rootId + childId!
    expect(logs.some((l) => l.includes('usage_report_dropped_permanent') && l.includes('poison-400-key'))).toBe(true)
    expect(await readPendingUsageEntries(sandboxDir)).toEqual([])
    const sum = await fetchUsageSummary(baseUrl, project.id, subject)
    expect(sum.inputTokens).toBe(500 + 300)
    expect(sum.outputTokens).toBe(50 + 30)
  })

  it('P2-1: sweepIdleUsageCatchup skips ownedByOther projects and defers concurrent SSE wakeups cleanly without racing or dropping them', async () => {
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-rt-p2-1-app-'))
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-rt-p2-1-work-'))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }))
    cleanups.push(() => rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }))
    process.env.AGY_APP_DATA_DIR = tmpAppDir

    const secret = 'ar_brg_rt_p2_1'
    const subject = 'sub_rt_p2_1'
    const server = makeMeteredServer(secret)
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const createProj = async (title: string) => {
      const res = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ title }),
      })
      return ((await res.json()) as { project: { id: string } }).project
    }

    const projOther = await createProj('Owned By Other Executor')
    const projRace = await createProj('Concurrent SSE vs Catchup')

    // Claim projOther with another live agent so `ownedByOther` is true!
    const otherClient = new AgentBridgeClient({ baseUrl, token: secret, agentId: 'other-live-agent' })
    await otherClient.claimProject(projOther.id, 180)

    const convOther = 'conv-owned-by-other'
    const convRace = 'conv-catchup-sse-race'
    for (const [cid, proj] of [
      [convOther, projOther],
      [convRace, projRace],
    ] as const) {
      const tp = getAgyTranscriptPath(cid, { AGY_APP_DATA_DIR: tmpAppDir })
      await mkdir(path.dirname(tp), { recursive: true })
      await writeFile(
        tp,
        `${JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 1200, output_tokens: 100 })}\n`,
        'utf8',
      )
      await writeWatchStateAtomic(workDir, {
        version: 1,
        projectId: proj.id,
        runner: 'agy',
        conversationId: cid,
        frontdeskConversationId: cid,
        workerConversationId: null,
        specialistConversations: {},
        lastHandledSeq: 0,
        initialized: true,
        lastRunAt: new Date().toISOString(),
        lastRunStatus: 'ok',
        lastError: null,
        turnCount: 1,
        workerTurnCount: 0,
        lastWorkerRunAt: null,
        lastWorkerStatus: null,
        lastWorkerError: null,
        transcriptCursors: { [cid]: -1 },
      })
    }

    // Intercept catch-up `reportUsage` on projRace so we can fire a concurrent SSE wakeup mid-catch-up!
    let catchupEnteredResolve!: () => void
    const catchupEntered = new Promise<void>((resolve) => {
      catchupEnteredResolve = resolve
    })
    let releaseCatchup!: () => void
    const catchupGate = new Promise<void>((resolve) => {
      releaseCatchup = resolve
    })

    const client = new AgentBridgeClient({ baseUrl, token: secret, agentId: 'this-watch-agent' })
    const origReport = client.reportUsage.bind(client)
    let catchupIntercepted = false
    client.reportUsage = async (pid, req) => {
      if (pid === projRace.id && !catchupIntercepted) {
        catchupIntercepted = true
        catchupEnteredResolve()
        await catchupGate
      }
      return origReport(pid, req)
    }

    let runnerCallsDuringCatchup = 0
    let runnerCallsAfterCatchup = 0
    let catchupFinished = false
    const daemon = new AgentWatchDaemon({
      config: makeRedteamWatchConfig({ url: baseUrl, token: secret, workDir }),
      client,
      logToStdout: false,
      runnerExecutor: async () => {
        if (!catchupFinished) runnerCallsDuringCatchup += 1
        else runnerCallsAfterCatchup += 1
        return { exitCode: 0, conversationId: convRace, durationMs: 5 }
      },
    })
    cleanups.push(() => daemon.stop())

    // Post a new customer event on projRace and start pollOnce -> catch-up runs first & blocks at catchupGate
    await fetch(`${baseUrl}/api/container/v1/projects/${projRace.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: 'Concurrent SSE wakeup message' }),
    })

    const pollPromise = daemon.pollOnce({ waitForRuns: true })
    await catchupEntered

    // Fire concurrent SSE wakeup while catch-up is mid-flight -> MUST NOT launch a concurrent turn!
    const internal = daemon as unknown as {
      handleSseWakeup: (pid: string) => Promise<void>
    }
    await internal.handleSseWakeup(projRace.id)
    expect(runnerCallsDuringCatchup).toBe(0)

    catchupFinished = true
    releaseCatchup()
    await pollPromise
    await daemon.waitForIdle()

    // projOther (ownedByOther) was skipped cleanly (0 usage reported by this Watch);
    // projRace completed catch-up AND then processed the customer message with zero overlap!
    expect((await fetchUsageSummary(baseUrl, projOther.id, subject)).inputTokens).toBe(0)
    expect((await fetchUsageSummary(baseUrl, projRace.id, subject)).inputTokens).toBe(1200)
    expect(runnerCallsDuringCatchup).toBe(0)
    expect(runnerCallsAfterCatchup).toBeGreaterThanOrEqual(1)
  })

  it('P2-2: never advances maxCompletedStepIndex onto a trailing unknown RUNNING step, while completed later steps still advance past earlier GENERIC:RUNNING', async () => {
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-rt-p2-2-app-'))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }))
    const env = { AGY_APP_DATA_DIR: tmpAppDir }

    const convId = 'conv-p2-2-trailing-run'
    const tPath = getAgyTranscriptPath(convId, env)
    await mkdir(path.dirname(tPath), { recursive: true })

    // Step 0 DONE, Step 1 GENERIC:RUNNING (permanent), Step 2 DONE, Step 3 trailing UNKNOWN_FUTURE_LLM_STEP:RUNNING (0 tokens so far!)
    await writeFile(
      tPath,
      [
        { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 100, output_tokens: 10 },
        { step_index: 1, type: 'GENERIC', status: 'RUNNING' },
        { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 200, output_tokens: 20 },
        { step_index: 3, type: 'FUTURE_REASONING_STEP', status: 'RUNNING', input_tokens: 0, output_tokens: 0 },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8',
    )

    const pass1 = await extractAgyTranscriptSteps(convId, -1, { env, retryDelaysMs: [0] })
    // Steps 0 & 2 billed (advancing cleanly past GENERIC:RUNNING at step 1), yet maxStepIndex MUST stop at 2 (NOT 3)!
    expect(pass1.steps.map((s) => s.stepIndex)).toEqual([0, 2])
    expect(pass1.maxStepIndex).toBe(2)

    // Now trailing Step 3 finalizes to DONE with real tokens -> MUST be billed on pass 2 (3 > 2)!
    await writeFile(
      tPath,
      [
        { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 100, output_tokens: 10 },
        { step_index: 1, type: 'GENERIC', status: 'RUNNING' },
        { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 200, output_tokens: 20 },
        { step_index: 3, type: 'FUTURE_REASONING_STEP', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 900, output_tokens: 90 },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8',
    )

    const pass2 = await extractAgyTranscriptSteps(convId, pass1.maxStepIndex, {
      env,
      retryDelaysMs: [0],
    })
    expect(pass2.steps.map((s) => s.stepIndex)).toEqual([3])
    expect(pass2.steps[0]!.inputTokens).toBe(900)
    expect(pass2.maxStepIndex).toBe(3)
  })
})
