import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BID_DELIVERY_RECIPE_V1,
  ReportProjectUsageRequestSchema,
  type ProjectUsageSummary,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '../client.ts'
import { InMemoryContainerServer } from '../mock-server.ts'
import { getProjectSandboxDir } from '../sandbox.ts'
import {
  collectAgySubagentTreeUsage,
  getAgyTranscriptPath,
} from '../subagent-tree.ts'
import {
  AgentWatchDaemon,
  PENDING_USAGE_FILENAME,
  STUDIO_DISPATCH_FILENAME,
  buildChunkedAgyUsagePayloads,
  collectTrackedAgyCatchupTargets,
  readPendingUsageEntries,
  readWatchState,
  writeWatchStateAtomic,
  type WatchConfig,
} from '../watch.ts'

function makeUsageWatchConfig(overrides: Partial<WatchConfig> = {}): WatchConfig {
  return {
    url: 'http://127.0.0.1:1',
    token: 'ar_brg_usage_test_secret',
    agentId: 'usage-leak-test-agent',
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

async function fetchProjectUsageSummary(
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

describe('P0 Warm-Frontdesk & Persistent-Session Token Billing Leak Regressions', () => {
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

  it('reproduces 14fed76c / 9a3a7e04 / 26c3e196: permanent GENERIC:RUNNING background command + CHECKPOINT compaction + CANCELED abort + warm turns preserve 100% exact token conservation', async () => {
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-usage-crime-app-'))
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-usage-crime-work-'))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }))
    cleanups.push(() => rm(workDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }))
    process.env.AGY_APP_DATA_DIR = tmpAppDir

    const secret = 'ar_brg_crime_scene_tok'
    const subject = 'sub_crime_pilot'
    const server = makeMeteredServer(secret)
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Warm Frontdesk Exact Conservation' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const convId = '14fed76c-warm-repro'
    const childConvId = 'fc4c529a-child-repro'
    const transcriptPath = getAgyTranscriptPath(convId, { AGY_APP_DATA_DIR: tmpAppDir })
    const childTranscriptPath = getAgyTranscriptPath(childConvId, { AGY_APP_DATA_DIR: tmpAppDir })
    await mkdir(path.dirname(transcriptPath), { recursive: true })
    await mkdir(path.dirname(childTranscriptPath), { recursive: true })

    // Real warm-pool child script (MJS so Node 24 runs cleanly from os.tmpdir() regardless of parent package.json!)
    const warmScriptPath = path.join(workDir, 'fake-warm-agy.mjs')
    await writeFile(
      warmScriptPath,
      `
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

const convId = ${JSON.stringify(convId)};
const childConvId = ${JSON.stringify(childConvId)};
const tPath = ${JSON.stringify(transcriptPath)};
const cPath = ${JSON.stringify(childTranscriptPath)};
let turn = 0;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  if (!line.trim()) return;
  turn += 1;
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId }) + '\\n');

  if (turn === 1) {
    // Exact 14fed76c crime scene: PLANNER_RESPONSE -> GENERIC:RUNNING (stays RUNNING forever!) -> PLANNER_RESPONSE -> CHECKPOINT (no model!)
    const rows = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 13364, cache_read_tokens: 232393, output_tokens: 214, tool_calls: [{ name: 'run_command' }] },
      { step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Command backgrounded as task' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 2406, cache_read_tokens: 243708, output_tokens: 378 },
      { step_index: 4, type: 'CHECKPOINT', status: 'DONE', input_tokens: 10942, cache_read_tokens: 505771, output_tokens: 6226 },
    ];
    appendFileSync(tPath, rows.map(r => JSON.stringify(r)).join('\\n') + '\\n', 'utf8');
    process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Turn 1 done' } }) + '\\n');
  } else if (turn === 2) {
    // Subsequent warm turn after permanent GENERIC:RUNNING at step 2 + child subagent spawn!
    const rows = [
      { step_index: 5, type: 'USER_INPUT', status: 'DONE' },
      { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 8013, cache_read_tokens: 246112, output_tokens: 271, tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Analyst"' } }] },
      { step_index: 7, type: 'GENERIC', status: 'DONE', content: 'Created the following subagent:\\n{"conversationId":' + JSON.stringify(childConvId) + ',"role":"Analyst"}\\nDone.' },
      { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 15620, cache_read_tokens: 265678, output_tokens: 19602 },
    ];
    appendFileSync(tPath, rows.map(r => JSON.stringify(r)).join('\\n') + '\\n', 'utf8');
    const childRows = [
      { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 5000, cache_read_tokens: 40000, output_tokens: 900 },
    ];
    appendFileSync(cPath, childRows.map(r => JSON.stringify(r)).join('\\n') + '\\n', 'utf8');
    process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Turn 2 done' } }) + '\\n');
  } else {
    // Turn 3: Aborted/canceled partial planner step with real consumed tokens -> MUST still be billed!
    const rows = [
      { step_index: 9, type: 'USER_INPUT', status: 'DONE' },
      { step_index: 10, type: 'PLANNER_RESPONSE', status: 'CANCELED', model: 'gemini-4-neon-high', input_tokens: 3927, cache_read_tokens: 336781, output_tokens: 3590 },
    ];
    appendFileSync(tPath, rows.map(r => JSON.stringify(r)).join('\\n') + '\\n', 'utf8');
    process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'ERROR', error: 'Canceled by timeout' } }) + '\\n');
  }
});
`,
      'utf8',
    )

    // Wrapper .cmd / shell shim so AgyWarmFrontdeskPool spawns node fake-warm-agy.mjs cleanly on Windows & POSIX
    const binPath =
      process.platform === 'win32'
        ? path.join(workDir, 'fake-agy.cmd')
        : path.join(workDir, 'fake-agy.sh')
    if (process.platform === 'win32') {
      await writeFile(binPath, `@echo off\r\n"${process.execPath}" "${warmScriptPath}" %*\r\n`, 'utf8')
    } else {
      await writeFile(binPath, `#!/bin/sh\nexec "${process.execPath}" "${warmScriptPath}" "$@"\n`, {
        mode: 0o755,
      })
    }

    const client = new AgentBridgeClient({
      baseUrl,
      token: secret,
      agentId: 'warm-conservation-agent',
    })
    const daemon = new AgentWatchDaemon({
      config: makeUsageWatchConfig({
        url: baseUrl,
        token: secret,
        workDir,
        agyBin: binPath,
        mode: 'dual',
        runner: 'agy',
        useServer: true,
        once: false,
        // Disable token-threshold rotation so this historical 245k-505k replay keeps the same warm process across all 3 turns.
        sessionMaxContextTokens: 0,
      }),
      client,
      baseRetryMs: 5,
      logToStdout: false,
    })
    cleanups.push(() => daemon.stop())

    // Turn 1
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: 'Turn 1: run background check' }),
    })
    await daemon.pollOnce({ waitForRuns: true })
    expect(daemon.getWarmFrontdeskProjects()).toContain(project.id)

    // Turn 2 (reuses the SAME warm frontdesk process!)
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: 'Turn 2: follow up after GENERIC:RUNNING' }),
    })
    await daemon.pollOnce({ waitForRuns: true })

    // Turn 3 (aborted/error turn with PLANNER_RESPONSE:CANCELED tokens)
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: 'Turn 3: canceled partial turn' }),
    })
    await daemon.pollOnce({ waitForRuns: true })

    const summary = await fetchProjectUsageSummary(baseUrl, project.id, subject)
    const expectedInput = 13364 + 2406 + 10942 + 8013 + 15620 + 5000 + 3927
    const expectedCacheRead = 232393 + 243708 + 505771 + 246112 + 265678 + 40000 + 336781
    const expectedOutput = 214 + 378 + 6226 + 271 + 19602 + 900 + 3590

    expect(summary.inputTokens).toBe(expectedInput)
    expect(summary.cacheReadTokens).toBe(expectedCacheRead)
    expect(summary.outputTokens).toBe(expectedOutput)

    const finalState = await readWatchState(workDir, project.id)
    expect(finalState?.transcriptCursors[convId]).toBe(10)
    expect(finalState?.transcriptCursors[childConvId]).toBe(0)
  })

  it('chunks oversized >500-step catch-up backlogs below schema limits, survives mid-batch HTTP 503 failure, and preserves exact 0-token conservation with 0 double-billing', async () => {
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-usage-chunk-app-'))
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-usage-chunk-work-'))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true }))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))
    process.env.AGY_APP_DATA_DIR = tmpAppDir

    const convId = 'conv-oversized-620'
    const tPath = getAgyTranscriptPath(convId, { AGY_APP_DATA_DIR: tmpAppDir })
    await mkdir(path.dirname(tPath), { recursive: true })

    // Write 620 billable steps (> 500 Zod schema max!) interleaved with GENERIC:RUNNING steps
    const lines: string[] = []
    let expectedIn = 0
    let expectedCr = 0
    let expectedOut = 0
    let stepIdx = 0
    for (let i = 0; i < 620; i += 1) {
      if (i === 10 || i === 300) {
        lines.push(JSON.stringify({ step_index: stepIdx++, type: 'GENERIC', status: 'RUNNING' }))
      }
      const inTok = 100 + i
      const crTok = 1000 + i * 2
      const outTok = 20 + (i % 7)
      expectedIn += inTok
      expectedCr += crTok
      expectedOut += outTok
      lines.push(
        JSON.stringify({
          step_index: stepIdx++,
          type: i === 250 ? 'CHECKPOINT' : 'PLANNER_RESPONSE',
          status: 'DONE',
          ...(i === 250 ? {} : { model: 'gemini-4-neon-high' }),
          input_tokens: inTok,
          cache_read_tokens: crTok,
          output_tokens: outTok,
        }),
      )
    }
    await writeFile(tPath, `${lines.join('\n')}\n`, 'utf8')

    // 1. Direct chunker verification: 620 steps -> 3 schema-valid chunks [250, 250, 120]
    const tree = await collectAgySubagentTreeUsage({
      projectId: 'prj_chunk_unit',
      rootConversationId: convId,
      cursors: {},
      env: { AGY_APP_DATA_DIR: tmpAppDir },
      retryDelaysMs: [0],
    })
    const chunks = buildChunkedAgyUsagePayloads({
      projectId: 'prj_chunk_unit',
      rootConversationId: convId,
      lane: 'frontdesk',
      turnCount: 1,
      treeResult: tree,
    })
    expect(chunks).toHaveLength(3)
    expect(chunks.map((c) => c.payload.conversationSteps![0]!.steps.length)).toEqual([250, 250, 120])
    expect(chunks.map((c) => c.payload.turnCount)).toEqual([1, 0, 0])
    for (const c of chunks) {
      expect(() => ReportProjectUsageRequestSchema.parse(c.payload)).not.toThrow()
    }
    expect(chunks.reduce((s, c) => s + (c.payload.inputTokens ?? 0), 0)).toBe(expectedIn)
    expect(chunks.reduce((s, c) => s + (c.payload.cacheReadTokens ?? 0), 0)).toBe(expectedCr)
    expect(chunks.reduce((s, c) => s + (c.payload.outputTokens ?? 0), 0)).toBe(expectedOut)

    // 2. End-to-end partial failure on chunk #2 (HTTP 503) + Watch restart recovery -> 0 lost, 0 double-billed!
    const secret = 'ar_brg_chunk_e2e'
    const subject = 'sub_chunk_e2e'
    const server = makeMeteredServer(secret)
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Chunked Backlog Recovery' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    // Pre-seed state as tracked from -1 (idle project with 620-step backlog)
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

    let reportAttempt = 0
    const client1 = new AgentBridgeClient({ baseUrl, token: secret, agentId: 'chunk-agent-1' })
    const origReport1 = client1.reportUsage.bind(client1)
    client1.reportUsage = async (pid, req) => {
      reportAttempt += 1
      if (reportAttempt === 2) {
        throw new Error('simulated HTTP 503 on chunk #2')
      }
      return origReport1(pid, req)
    }

    const daemon1 = new AgentWatchDaemon({
      config: makeUsageWatchConfig({ url: baseUrl, token: secret, workDir }),
      client: client1,
      logToStdout: false,
    })
    cleanups.push(() => daemon1.stop())

    await daemon1.pollOnce({ waitForRuns: true })

    // Chunk 0 succeeded (250 steps committed), chunks 1 & 2 persisted to .ar-pending-usage.json!
    const midState = await readWatchState(workDir, project.id)
    expect(midState?.transcriptCursors[convId]).toBe(chunks[0]!.nextCursors![convId])
    const pendingOnDisk = await readPendingUsageEntries(getProjectSandboxDir(workDir, project.id))
    expect(pendingOnDisk).toHaveLength(2)

    await daemon1.stop()

    // Simulate Watch restart (brand-new daemon instance with empty in-memory dirtyUsageProjects!)
    const client2 = new AgentBridgeClient({ baseUrl, token: secret, agentId: 'chunk-agent-2' })
    const daemon2 = new AgentWatchDaemon({
      config: makeUsageWatchConfig({ url: baseUrl, token: secret, workDir }),
      client: client2,
      logToStdout: false,
    })
    cleanups.push(() => daemon2.stop())

    await daemon2.pollOnce({ waitForRuns: true })
    // Second idle sweep & replay MUST NOT double-bill a single token!
    await daemon2.pollOnce({ waitForRuns: true })

    const finalSummary = await fetchProjectUsageSummary(baseUrl, project.id, subject)
    expect(finalSummary.inputTokens).toBe(expectedIn)
    expect(finalSummary.cacheReadTokens).toBe(expectedCr)
    expect(finalSummary.outputTokens).toBe(expectedOut)

    const finalState = await readWatchState(workDir, project.id)
    expect(finalState?.transcriptCursors[convId]).toBe(stepIdx - 1)

    // .ar-pending-usage.json is cleanly removed after flush!
    const pendingAfter = await readPendingUsageEntries(getProjectSandboxDir(workDir, project.id))
    expect(pendingAfter).toEqual([])
    const pendingPath = path.join(getProjectSandboxDir(workDir, project.id), PENDING_USAGE_FILENAME)
    await expect(readFile(pendingPath, 'utf8')).rejects.toThrow()
  })

  it('prevents Turn-1 loss after transient reportUsage failure + Watch restart, catches up post-turn subagents & lagged 14fed76c cursors on startup, and never retroactively bills legacy pre-cursor projects', async () => {
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-usage-restart-app-'))
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-usage-restart-work-'))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true }))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))
    process.env.AGY_APP_DATA_DIR = tmpAppDir

    const secret = 'ar_brg_restart_catchup'
    const subject = 'sub_restart_catchup'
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

    // Project A: Brand-new conversation whose Turn-1 reportUsage fails (503) right before Watch restarts!
    const projA = await createProj('Turn 1 Failure Across Restart')
    // Project B: Lagged cursor (like 14fed76c at 818 + child subagent finishing after parent turn)
    const projB = await createProj('Idle Startup Catch-Up')
    // Project C: Pre-step-billing legacy project with empty transcriptCursors: {} -> MUST NOT retroactively bill!
    const projC = await createProj('Legacy Pre-Cursor Safety')

    const convA = 'conv-turn1-restart-a'
    const tPathA = getAgyTranscriptPath(convA, { AGY_APP_DATA_DIR: tmpAppDir })
    await mkdir(path.dirname(tPathA), { recursive: true })

    // Seed Project B transcript (already billed <= 818; step 819 GENERIC:RUNNING; steps 820..822 + child subagent unbilled!)
    const convB = 'conv-lagged-14fed76c-b'
    const convBChild = 'conv-lagged-child-b'
    const tPathB = getAgyTranscriptPath(convB, { AGY_APP_DATA_DIR: tmpAppDir })
    const tPathBChild = getAgyTranscriptPath(convBChild, { AGY_APP_DATA_DIR: tmpAppDir })
    await mkdir(path.dirname(tPathB), { recursive: true })
    await mkdir(path.dirname(tPathBChild), { recursive: true })
    await writeFile(
      tPathB,
      [
        { step_index: 818, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 999999, cache_read_tokens: 0, output_tokens: 0 },
        { step_index: 819, type: 'GENERIC', status: 'RUNNING' },
        { step_index: 820, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 4000, cache_read_tokens: 20000, output_tokens: 500, tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Verifier"' } }] },
        { step_index: 821, type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n{"conversationId":"${convBChild}"}\nok` },
        { step_index: 822, type: 'CHECKPOINT', status: 'DONE', input_tokens: 1500, cache_read_tokens: 10000, output_tokens: 300 },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8',
    )
    await writeFile(
      tPathBChild,
      `${JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 2500, cache_read_tokens: 5000, output_tokens: 400 })}\n`,
      'utf8',
    )
    await writeWatchStateAtomic(workDir, {
      version: 1,
      projectId: projB.id,
      runner: 'agy',
      conversationId: convB,
      frontdeskConversationId: convB,
      workerConversationId: null,
      specialistConversations: {},
      lastHandledSeq: 10,
      initialized: true,
      lastRunAt: new Date().toISOString(),
      lastRunStatus: 'ok',
      lastError: null,
      turnCount: 10,
      workerTurnCount: 0,
      lastWorkerRunAt: null,
      lastWorkerStatus: null,
      lastWorkerError: null,
      transcriptCursors: { [convB]: 818 },
    })

    // Seed Project C legacy pre-cursor state (absent from transcriptCursors!)
    const convC = 'conv-legacy-untracked-c'
    const tPathC = getAgyTranscriptPath(convC, { AGY_APP_DATA_DIR: tmpAppDir })
    await mkdir(path.dirname(tPathC), { recursive: true })
    await writeFile(
      tPathC,
      `${JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 888888, output_tokens: 11111 })}\n`,
      'utf8',
    )
    await writeWatchStateAtomic(workDir, {
      version: 1,
      projectId: projC.id,
      runner: 'agy',
      conversationId: convC,
      frontdeskConversationId: convC,
      workerConversationId: null,
      specialistConversations: {},
      lastHandledSeq: 10,
      initialized: true,
      lastRunAt: new Date().toISOString(),
      lastRunStatus: 'ok',
      lastError: null,
      turnCount: 5,
      workerTurnCount: 0,
      lastWorkerRunAt: null,
      lastWorkerStatus: null,
      lastWorkerError: null,
      transcriptCursors: {},
    })

    // Customer sends message #1 on Project A
    await fetch(`${baseUrl}/api/container/v1/projects/${projA.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: 'Turn 1 on brand-new conversation' }),
    })

    // Daemon 1: fails reportUsage on Project A Turn 1, then dies (Watch restart!)
    const client1 = new AgentBridgeClient({ baseUrl, token: secret, agentId: 'restart-agent-1' })
    const origReport1 = client1.reportUsage.bind(client1)
    client1.reportUsage = async (pid, req) => {
      if (pid === projA.id) {
        throw new Error('simulated transient 503 during Turn 1')
      }
      return origReport1(pid, req)
    }

    const daemon1 = new AgentWatchDaemon({
      config: makeUsageWatchConfig({ url: baseUrl, token: secret, workDir }),
      client: client1,
      logToStdout: false,
      runnerExecutor: async (req) => {
        if (req.project.id === projA.id) {
          await writeFile(
            tPathA,
            `${JSON.stringify({
              step_index: 0,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              model: 'gemini-4-neon-high',
              input_tokens: 7777,
              cache_read_tokens: 10000,
              output_tokens: 888,
            })}\n`,
            'utf8',
          )
          return { exitCode: 0, conversationId: convA, durationMs: 10 }
        }
        return { exitCode: 0, conversationId: null, durationMs: 5 }
      },
    })
    cleanups.push(() => daemon1.stop())

    await daemon1.pollOnce({ waitForRuns: true })

    // Verify Turn 1 registered convA = -1 in transcriptCursors even though reportUsage failed!
    const stateAAfterFail = await readWatchState(workDir, projA.id)
    expect(stateAAfterFail?.transcriptCursors[convA]).toBe(-1)

    // Delete .ar-pending-usage.json deliberately to prove that EVEN IF Watch crashed before writing pending-usage,
    // transcriptCursors[convA] = -1 + startup catch-up STILL recovers 100% of Turn 1 and Turn 2 never wipes it!
    await rm(path.join(getProjectSandboxDir(workDir, projA.id), PENDING_USAGE_FILENAME), {
      force: true,
    }).catch(() => {})
    await daemon1.stop()

    // Also simulate a late-finishing child subagent step on Project B after Watch restarts
    await appendFile(
      tPathBChild,
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 1200, cache_read_tokens: 3000, output_tokens: 200 })}\n`,
      'utf8',
    )

    // Customer sends Turn 2 on Project A after restart
    await fetch(`${baseUrl}/api/container/v1/projects/${projA.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: 'Turn 2 after restart' }),
    })

    // Daemon 2 (post-restart): runs Turn 2 on Project A + idle startup catch-up on Project A & B!
    const client2 = new AgentBridgeClient({ baseUrl, token: secret, agentId: 'restart-agent-2' })
    const daemon2 = new AgentWatchDaemon({
      config: makeUsageWatchConfig({ url: baseUrl, token: secret, workDir }),
      client: client2,
      logToStdout: false,
      runnerExecutor: async (req) => {
        if (req.project.id === projA.id) {
          await appendFile(
            tPathA,
            `${JSON.stringify({
              step_index: 1,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              model: 'gemini-4-neon-high',
              input_tokens: 3333,
              cache_read_tokens: 20000,
              output_tokens: 444,
            })}\n`,
            'utf8',
          )
          return { exitCode: 0, conversationId: convA, durationMs: 10 }
        }
        return { exitCode: 0, conversationId: null, durationMs: 5 }
      },
    })
    cleanups.push(() => daemon2.stop())

    await daemon2.pollOnce({ waitForRuns: true })

    // Project A: BOTH Turn 1 (step 0) AND Turn 2 (step 1) billed with ZERO loss & ZERO double-billing!
    const sumA = await fetchProjectUsageSummary(baseUrl, projA.id, subject)
    expect(sumA.inputTokens).toBe(7777 + 3333)
    expect(sumA.cacheReadTokens).toBe(10000 + 20000)
    expect(sumA.outputTokens).toBe(888 + 444)

    // Project B: Steps 820 + 822 (NOT 818!) + child subagent steps 0 & 1 ALL caught up automatically while idle!
    const sumB = await fetchProjectUsageSummary(baseUrl, projB.id, subject)
    expect(sumB.inputTokens).toBe(4000 + 1500 + 2500 + 1200)
    expect(sumB.cacheReadTokens).toBe(20000 + 10000 + 5000 + 3000)
    expect(sumB.outputTokens).toBe(500 + 300 + 400 + 200)
    const stateB = await readWatchState(workDir, projB.id)
    expect(stateB?.transcriptCursors[convB]).toBe(822)
    expect(stateB?.transcriptCursors[convBChild]).toBe(1)

    // Project C: Legacy project absent from transcriptCursors -> 0 tokens retroactively billed!
    const sumC = await fetchProjectUsageSummary(baseUrl, projC.id, subject)
    expect(sumC.inputTokens).toBe(0)
    expect(sumC.billableTokens).toBe(0)

    // Replay same catch-up sweep on a third Watch restart -> 0 double-billing across all projects!
    await daemon2.stop()
    const daemon3 = new AgentWatchDaemon({
      config: makeUsageWatchConfig({ url: baseUrl, token: secret, workDir }),
      client: new AgentBridgeClient({ baseUrl, token: secret, agentId: 'restart-agent-3' }),
      logToStdout: false,
    })
    cleanups.push(() => daemon3.stop())
    await daemon3.pollOnce({ waitForRuns: true })

    const sumAAfter = await fetchProjectUsageSummary(baseUrl, projA.id, subject)
    const sumBAfter = await fetchProjectUsageSummary(baseUrl, projB.id, subject)
    expect(sumAAfter.inputTokens).toBe(sumA.inputTokens)
    expect(sumBAfter.inputTokens).toBe(sumB.inputTokens)
    expect(sumBAfter.billableTokens).toBe(sumB.billableTokens)
  })

  it('orders tracked catch-up targets cleanly across frontdesk, specialist workers, and archived pre-/clear conversations', () => {
    const targets = collectTrackedAgyCatchupTargets(
      {
        version: 1,
        projectId: 'prj_targets',
        runner: 'agy',
        conversationId: 'conv_fd_new',
        frontdeskConversationId: 'conv_fd_new',
        workerConversationId: 'conv_wk_default',
        specialistConversations: {
          compliance_qa: 'conv_spec_qa',
          untracked_legacy: 'conv_untracked',
        },
        lastHandledSeq: 5,
        initialized: true,
        lastRunAt: null,
        lastRunStatus: null,
        lastError: null,
        turnCount: 3,
        workerTurnCount: 1,
        lastWorkerRunAt: null,
        lastWorkerStatus: null,
        lastWorkerError: null,
        transcriptCursors: {
          conv_fd_new: 10,
          conv_wk_default: 20,
          conv_spec_qa: 93,
          conv_fd_before_clear: 45,
        },
      },
      'dual',
    )
    expect(targets).toEqual([
      { conversationId: 'conv_fd_new', lane: 'frontdesk', role: 'coordinator' },
      { conversationId: 'conv_wk_default', lane: 'worker', role: 'worker' },
      { conversationId: 'conv_spec_qa', lane: 'worker', role: 'compliance_qa' },
      { conversationId: 'conv_fd_before_clear', lane: 'worker', role: 'archived_worker' },
    ])
  })

  it('persists non-transcript fallback usage across Watch restart when transcript file is unavailable', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-usage-fallback-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const secret = 'ar_brg_fallback_tok'
    const subject = 'sub_fallback_user'
    const server = makeMeteredServer(secret)
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Fallback Worker Usage Persistence' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const sandboxDir = getProjectSandboxDir(workDir, project.id)
    await mkdir(sandboxDir, { recursive: true })
    await writeFile(
      path.join(sandboxDir, STUDIO_DISPATCH_FILENAME),
      JSON.stringify({
        taskType: 'analyze',
        summary: 'Analyze with fallback usage',
        requestedAt: new Date().toISOString(),
      }),
      'utf8',
    )

    const client1 = new AgentBridgeClient({ baseUrl, token: secret, agentId: 'fb-agent-1' })
    client1.reportUsage = async () => {
      throw new Error('simulated 503 on worker fallback report')
    }

    const daemon1 = new AgentWatchDaemon({
      config: makeUsageWatchConfig({ url: baseUrl, token: secret, workDir, runner: 'claude' }),
      client: client1,
      logToStdout: false,
      runnerExecutor: async (req) => ({
        exitCode: 0,
        conversationId: req.lane === 'frontdesk' ? 'claude-fd-1' : 'claude-wk-1',
        durationMs: 10,
        usage:
          req.lane === 'frontdesk'
            ? { inputTokens: 1100, cacheReadTokens: 2000, outputTokens: 100, model: 'claude-sonnet' }
            : { inputTokens: 4200, cacheReadTokens: 8000, outputTokens: 600, model: 'claude-sonnet' },
      }),
    })
    cleanups.push(() => daemon1.stop())

    await daemon1.pollOnce({ waitForRuns: true })
    const persisted = await readPendingUsageEntries(sandboxDir)
    expect(persisted).toHaveLength(2)
    await daemon1.stop()

    // Restart with healthy client -> hydrates .ar-pending-usage.json and bills BOTH frontdesk & worker exact tokens once!
    const daemon2 = new AgentWatchDaemon({
      config: makeUsageWatchConfig({ url: baseUrl, token: secret, workDir, runner: 'claude' }),
      client: new AgentBridgeClient({ baseUrl, token: secret, agentId: 'fb-agent-2' }),
      logToStdout: false,
    })
    cleanups.push(() => daemon2.stop())

    await daemon2.pollOnce({ waitForRuns: true })
    await daemon2.pollOnce({ waitForRuns: true })

    const summary = await fetchProjectUsageSummary(baseUrl, project.id, subject)
    expect(summary.inputTokens).toBe(5300)
    expect(summary.cacheReadTokens).toBe(10000)
    expect(summary.outputTokens).toBe(700)
    expect(await readPendingUsageEntries(sandboxDir)).toEqual([])
  })
})
