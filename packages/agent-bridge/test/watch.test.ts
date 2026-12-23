import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '../src/client.ts'
import { parseCliArgs } from '../src/cli.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import {
  AgentWatchDaemon,
  buildRunnerCommand,
  parseRunnerJsonOutput,
  readWatchState,
  redactSecrets,
  type RunnerTurnRequest,
  type WatchConfig,
} from '../src/watch.ts'

interface RecordedRunnerCall {
  projectId: string
  sandboxDir: string
  promptFile: string
  sessionId: string
  turnReason: string
  lastEventSeq: string
  promptText: string
  returnedSessionId: string
}

async function createMockCliRunnerScript(dir: string): Promise<{
  scriptPath: string
  logPath: string
  customCmd: string
}> {
  const scriptPath = path.join(dir, 'mock-ai-runner.mjs')
  const logPath = path.join(dir, 'runner-calls.jsonl')

  // Fast mock CLI runner that reads AR_* env vars, logs invocation details, posts an agent reply
  // (or clarification_form on Turn 1) back to the container server, and prints agy-compatible JSON.
  const code = `
import { appendFile, readFile } from 'node:fs/promises';

const logPath = ${JSON.stringify(logPath)};
const projectId = process.env.AR_PROJECT_ID || '';
const sandboxDir = process.env.AR_SANDBOX_DIR || '';
const promptFile = process.env.AR_PROMPT_FILE || '';
const incomingSession = process.env.AR_SESSION_ID || '';
const turnReason = process.env.AR_TURN_REASON || '';
const lastEventSeq = process.env.AR_LAST_EVENT_SEQ || '0';
const bridgeUrl = process.env.AR_BRIDGE_URL || '';
const bridgeToken = process.env.AR_BRIDGE_TOKEN || '';
const agentId = process.env.AR_AGENT_ID || 'mock-agent';

const promptText = promptFile ? await readFile(promptFile, 'utf8') : '';
const returnedSessionId = incomingSession || ('conv_' + projectId + '_1');

await appendFile(logPath, JSON.stringify({
  projectId,
  sandboxDir,
  promptFile,
  sessionId: incomingSession,
  turnReason,
  lastEventSeq,
  promptText,
  returnedSessionId,
}) + '\\n', 'utf8');

if (process.env.MOCK_RUNNER_ECHO_SECRET_ERROR === '1') {
  process.stderr.write('Simulated failure with leaked token=' + bridgeToken + ' Bearer ' + bridgeToken + '\\n');
  process.exit(1);
}

// Post an agent event back to the container server just like a real local AI calling MCP tools
const headers = {
  'Authorization': 'Bearer ' + bridgeToken,
  'X-Agent-Id': agentId,
  'Content-Type': 'application/json',
};

if (turnReason === 'new_project') {
  await fetch(bridgeUrl + '/api/bridge/v1/projects/' + encodeURIComponent(projectId) + '/events', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      payload: {
        kind: 'card',
        cardId: 'crd_clarify_auto',
        card: {
          type: 'clarification_form',
          title: 'Need quick details',
          fields: [{ id: 'priority', label: 'Priority', type: 'text', required: true }],
        },
      },
    }),
  });
} else {
  await fetch(bridgeUrl + '/api/bridge/v1/projects/' + encodeURIComponent(projectId) + '/events', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      payload: {
        kind: 'text',
        body: 'Processed events up to seq ' + lastEventSeq,
        format: 'markdown',
        attachments: [],
      },
    }),
  });
}

process.stdout.write(JSON.stringify({
  conversation_id: returnedSessionId,
  status: 'SUCCESS',
  response: 'Handled turn',
  num_turns: incomingSession ? 2 : 1,
}) + '\\n');
`
  await writeFile(scriptPath, code, 'utf8')
  const customCmd = `"${process.execPath}" "${scriptPath}"`
  return { scriptPath, logPath, customCmd }
}

async function readRunnerCalls(logPath: string): Promise<RecordedRunnerCall[]> {
  try {
    const raw = await readFile(logPath, 'utf8')
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => JSON.parse(line) as RecordedRunnerCall)
  } catch {
    return []
  }
}

function makeBaseWatchConfig(overrides: Partial<WatchConfig> = {}): WatchConfig {
  return {
    url: 'http://127.0.0.1:1',
    token: 'ar_brg_super_secret_token_987654',
    agentId: 'watch-agent-01',
    workDir: os.tmpdir(),
    runner: 'agy',
    pollIntervalMs: 500,
    leaseTtlSeconds: 180,
    once: false,
    maxConcurrentRuns: 3,
    runTimeoutMs: 60_000,
    agySkipPermissions: true,
    agyNoServer: false,
    smartStartupSeed: true,
    ...overrides,
  }
}

describe('agent-bridge watch unit helpers', () => {
  it('builds exact CLI arguments for agy, claude, codex, and custom runners on Turn 1 and resume', () => {
    const reqBase: RunnerTurnRequest = {
      project: {
        id: 'prj_abc',
        containerId: 'generic-workspace-v1',
        subject: 'sub_1',
        title: 'Demo',
        status: 'claimed',
        currentStageId: null,
        intakeData: {},
        mountedVaultProfileId: null,
        claimedBy: 'watch-agent-01',
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 2,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      sandboxDir: '/tmp/ar-work/prj_abc',
      promptFile: '/tmp/ar-work/prj_abc/.ar-watch-prompt.md',
      promptText: 'Short prompt',
      conversationId: null,
      reason: 'new_project',
      newCustomerEvents: [],
      lastEventSeq: 0,
      signal: new AbortController().signal,
    }

    const agyTurn1 = buildRunnerCommand(
      makeBaseWatchConfig({ runner: 'agy', model: 'Gemini Neon (High)', effort: 'high' }),
      reqBase,
    )
    expect(agyTurn1.command).toBe('agy')
    expect(agyTurn1.args).toEqual([
      '-p',
      'Short prompt',
      '--mode',
      'auto',
      '--dangerously-skip-permissions',
      '--output-format',
      'json',
      '--model',
      'Gemini Neon (High)',
      '--effort',
      'high',
      '--add-dir',
      '/tmp/ar-work/prj_abc',
    ])

    const agyResume = buildRunnerCommand(
      makeBaseWatchConfig({ runner: 'agy', agySkipPermissions: false }),
      { ...reqBase, conversationId: 'conv-123' },
    )
    expect(agyResume.args).toEqual([
      '-p',
      'Short prompt',
      '--conversation',
      'conv-123',
      '--mode',
      'auto',
      '--output-format',
      'json',
      '--add-dir',
      '/tmp/ar-work/prj_abc',
    ])

    const claudeResume = buildRunnerCommand(
      makeBaseWatchConfig({ runner: 'claude', model: 'claude-sonnet' }),
      { ...reqBase, conversationId: 'sess-999' },
    )
    expect(claudeResume.command).toBe('claude')
    expect(claudeResume.args).toEqual([
      '-p',
      'Short prompt',
      '--output-format',
      'json',
      '--resume',
      'sess-999',
      '--model',
      'claude-sonnet',
    ])

    const codexTurn1 = buildRunnerCommand(makeBaseWatchConfig({ runner: 'codex' }), reqBase)
    expect(codexTurn1.command).toBe('codex')
    expect(codexTurn1.args).toEqual(['exec', 'Short prompt'])

    const codexResume = buildRunnerCommand(makeBaseWatchConfig({ runner: 'codex' }), {
      ...reqBase,
      conversationId: 'cdx-77',
    })
    expect(codexResume.args).toEqual(['exec', 'resume', 'cdx-77', 'Short prompt'])

    const customCmd = buildRunnerCommand(
      makeBaseWatchConfig({ runner: 'custom', customCmd: 'my-runner --run' }),
      { ...reqBase, conversationId: 'cust-1' },
    )
    expect(customCmd.shell).toBe(true)
    expect(customCmd.env.AR_PROJECT_ID).toBe('prj_abc')
    expect(customCmd.env.AR_SANDBOX_DIR).toBe('/tmp/ar-work/prj_abc')
    expect(customCmd.env.AR_PROMPT_FILE).toBe('/tmp/ar-work/prj_abc/.ar-watch-prompt.md')
    expect(customCmd.env.AR_SESSION_ID).toBe('cust-1')
  })

  it('parses conversation_id / session_id from agy and claude JSON outputs', () => {
    expect(
      parseRunnerJsonOutput(
        '{"conversation_id":"1990cf28-efa2-415d-a292-e8bd7361e6e2","status":"SUCCESS","num_turns":2}',
      ),
    ).toEqual({
      conversationId: '1990cf28-efa2-415d-a292-e8bd7361e6e2',
      status: 'SUCCESS',
      numTurns: 2,
      durationSeconds: undefined,
    })

    expect(
      parseRunnerJsonOutput('some debug line\n{"session_id":"sess_claude_42","status":"ok"}\n'),
    ).toMatchObject({
      conversationId: 'sess_claude_42',
      status: 'ok',
    })
  })

  it('redacts tokens and bearer credentials from all strings', () => {
    const raw =
      'Error calling API Authorization: Bearer ar_brg_live_abc123 AR_BRIDGE_TOKEN=custom_secret_xyz'
    const safe = redactSecrets(raw, ['custom_secret_xyz'])
    expect(safe).not.toContain('ar_brg_live_abc123')
    expect(safe).not.toContain('custom_secret_xyz')
    expect(safe).toContain('[REDACTED]')
  })

  it('parses default MCP mode and watch subcommand CLI flags compatibly', () => {
    const mcpParsed = parseCliArgs([], {
      AR_BRIDGE_URL: 'https://example.test',
      AR_BRIDGE_TOKEN: 'ar_brg_123',
    })
    expect(mcpParsed.mode).toBe('run')

    const watchParsed = parseCliArgs(['watch', '--once', '--runner', 'claude', '--poll-ms', '2000'], {
      AR_BRIDGE_URL: 'https://example.test',
      AR_BRIDGE_TOKEN: 'ar_brg_123',
      AR_WATCH_MODEL: 'sonnet',
    })
    expect(watchParsed.mode).toBe('watch')
    if (watchParsed.mode === 'watch') {
      expect(watchParsed.config.runner).toBe('claude')
      expect(watchParsed.config.model).toBe('sonnet')
      expect(watchParsed.config.once).toBe(true)
      expect(watchParsed.config.pollIntervalMs).toBe(2000)
    }
  })
})

describe('agent-bridge autonomous watch daemon E2E', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('auto-claims new project, coalesces customer replies + card responses with persistent conversationId, and survives daemon restart with 0 duplicates', async () => {
    const secretToken = 'ar_brg_watch_e2e_secret_999'
    const server = new InMemoryContainerServer({ bridgeToken: secretToken })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-e2e-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const workDir = path.join(tmpRoot, 'ar-work')
    const instructionsPath = path.join(tmpRoot, 'persona.md')
    await writeFile(instructionsPath, 'Always confirm receipt with a concise checklist.', 'utf8')

    const mockRunner = await createMockCliRunnerScript(tmpRoot)

    // Customer creates a brand-new project and uploads an input file
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_cust_1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Autonomous Watch Demo Project' }),
    })
    expect(createRes.status).toBe(201)
    const { project } = (await createRes.json()) as { project: { id: string } }

    const uploadRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
      method: 'POST',
      headers: {
        'X-Subject': 'sub_cust_1',
        'Content-Type': 'application/octet-stream',
        'X-Sandbox-Path': 'brief/spec.txt',
        'X-Sandbox-Filename': 'spec.txt',
      },
      body: 'Initial customer brief',
    })
    expect(uploadRes.status).toBe(201)

    const daemon1 = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'watch-node-1',
        workDir,
        runner: 'custom',
        customCmd: mockRunner.customCmd,
        instructionsFile: instructionsPath,
      }),
      logToStdout: false,
    })
    cleanups.push(() => daemon1.stop())

    // Poll 1: auto-claims, syncs files, invokes Turn 1, saves conversationId & lastHandledSeq
    const sweep1 = await daemon1.pollOnce({ waitForRuns: true })
    expect(sweep1.triggered).toEqual([project.id])

    const callsAfterTurn1 = await readRunnerCalls(mockRunner.logPath)
    expect(callsAfterTurn1).toHaveLength(1)
    expect(callsAfterTurn1[0]!.turnReason).toBe('new_project')
    expect(callsAfterTurn1[0]!.sessionId).toBe('')
    expect(callsAfterTurn1[0]!.promptText).toContain('Always confirm receipt with a concise checklist.')
    expect(callsAfterTurn1[0]!.promptText).not.toContain(secretToken)

    const savedState1 = await readWatchState(workDir, project.id)
    expect(savedState1).not.toBeNull()
    expect(savedState1!.conversationId).toBe(`conv_${project.id}_1`)
    expect(savedState1!.lastHandledSeq).toBe(1) // mock runner posted clarification_form as seq 1
    expect(savedState1!.turnCount).toBe(1)

    // Verify file was synced into sandbox
    const syncedFile = await readFile(
      path.join(getProjectSandboxDir(workDir, project.id), 'inputs', 'brief', 'spec.txt'),
      'utf8',
    )
    expect(syncedFile).toBe('Initial customer brief')

    // Idle poll: 0 new runs
    const sweepIdle = await daemon1.pollOnce({ waitForRuns: true })
    expect(sweepIdle.triggered).toEqual([])
    expect(sweepIdle.idle).toContain(project.id)
    expect(await readRunnerCalls(mockRunner.logPath)).toHaveLength(1)

    // Customer posts 2 chat messages + submits clarification_form before next poll -> coalesced into ONE resume turn!
    const msg1 = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_cust_1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'First follow-up question' }),
    })
    expect(msg1.status).toBe(201)

    const msg2 = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_cust_1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Second detail before you start' }),
    })
    expect(msg2.status).toBe(201)

    const clarRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/cards/crd_clarify_auto/respond`,
      {
        method: 'POST',
        headers: { 'X-Subject': 'sub_cust_1', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'submit',
          values: { priority: 'P0 urgent' },
        }),
      },
    )
    expect(clarRes.status).toBe(200)

    const sweep2 = await daemon1.pollOnce({ waitForRuns: true })
    expect(sweep2.triggered).toEqual([project.id])

    const callsAfterTurn2 = await readRunnerCalls(mockRunner.logPath)
    expect(callsAfterTurn2).toHaveLength(2)
    expect(callsAfterTurn2[1]!.turnReason).toBe('customer_events')
    expect(callsAfterTurn2[1]!.sessionId).toBe(`conv_${project.id}_1`)
    expect(callsAfterTurn2[1]!.promptText).toContain('First follow-up question')
    expect(callsAfterTurn2[1]!.promptText).toContain('Second detail before you start')
    expect(callsAfterTurn2[1]!.promptText).toContain('P0 urgent')

    const savedState2 = await readWatchState(workDir, project.id)
    expect(savedState2!.lastHandledSeq).toBe(5) // seq 2,3,4 customer + seq 5 agent reply
    expect(savedState2!.turnCount).toBe(2)

    await daemon1.stop()

    // Simulated daemon restart: brand-new daemon pointing at same workDir
    const daemon2 = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'watch-node-1',
        workDir,
        runner: 'custom',
        customCmd: mockRunner.customCmd,
      }),
      logToStdout: false,
    })
    cleanups.push(() => daemon2.stop())

    // First poll after restart skips already-handled events (0 duplicates!)
    const restartIdle = await daemon2.pollOnce({ waitForRuns: true })
    expect(restartIdle.triggered).toEqual([])
    expect(await readRunnerCalls(mockRunner.logPath)).toHaveLength(2)

    // New customer message arrives after restart -> immediately caught and resumes persisted conversationId!
    const msg3 = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_cust_1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Post-restart message' }),
    })
    expect(msg3.status).toBe(201)

    const restartActive = await daemon2.pollOnce({ waitForRuns: true })
    expect(restartActive.triggered).toEqual([project.id])
    const callsAfterTurn3 = await readRunnerCalls(mockRunner.logPath)
    expect(callsAfterTurn3).toHaveLength(3)
    expect(callsAfterTurn3[2]!.sessionId).toBe(`conv_${project.id}_1`)
    expect(callsAfterTurn3[2]!.promptText).toContain('Post-restart message')

    // Verify watch.log NEVER contains the secret token
    await daemon2.flushLogs()
    const watchLog = await readFile(path.join(workDir, 'watch.log'), 'utf8')
    expect(watchLog).toContain('run_start')
    expect(watchLog).toContain('run_finish')
    expect(watchLog).not.toContain(secretToken)
  })

  it('smart startup seed skips pre-existing already-answered projects (agent seq 60 > customer seq 55) and immediately reacts to seq 61', async () => {
    const secretToken = 'ar_brg_seed_secret_777'
    const server = new InMemoryContainerServer({ bridgeToken: secretToken })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-seed-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const workDir = path.join(tmpRoot, 'ar-work')

    // Create project and populate 55 customer/agent events + final agent events up to seq 60
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_existing', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Pre-existing Active Project' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const bridgeClient = new AgentBridgeClient({
      baseUrl,
      token: secretToken,
      agentId: 'watch-node-seed',
    })
    await bridgeClient.claimProject(project.id, 300)

    // Populate events #1..#55 ending with a customer message at #55, then agent replies #56..#60
    for (let i = 1; i <= 54; i += 1) {
      await bridgeClient.postEvent(project.id, {
        payload: { kind: 'text', body: `Historical event ${i}`, format: 'plain', attachments: [] },
      })
    }
    const cust55 = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_existing', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Customer message at seq 55' }),
    })
    expect(((await cust55.json()) as { event: { seq: number } }).event.seq).toBe(55)

    for (let i = 56; i <= 60; i += 1) {
      await bridgeClient.postEvent(project.id, {
        payload: { kind: 'text', body: `Agent reply ${i}`, format: 'plain', attachments: [] },
      })
    }

    const invokedTurns: RunnerTurnRequest[] = []
    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'watch-node-seed',
        workDir,
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        invokedTurns.push(req)
        return {
          exitCode: 0,
          conversationId: 'conv_seeded_new',
          durationMs: 12,
        }
      },
    })
    cleanups.push(() => daemon.stop())

    // Startup poll: sees agent seq 60 > customer seq 55 -> seeds at 60, ZERO AI turns!
    const sweepSeed = await daemon.pollOnce({ waitForRuns: true })
    expect(sweepSeed.seededIdle).toEqual([project.id])
    expect(sweepSeed.triggered).toEqual([])
    expect(invokedTurns).toHaveLength(0)

    const seededState = await readWatchState(workDir, project.id)
    expect(seededState).not.toBeNull()
    expect(seededState!.lastHandledSeq).toBe(60)
    expect(seededState!.conversationId).toBeNull()

    // Customer now sends seq 61 -> immediately triggers turn with handoff notice!
    const cust61 = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_existing', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Brand new customer reply at seq 61' }),
    })
    expect(((await cust61.json()) as { event: { seq: number } }).event.seq).toBe(61)

    const sweep61 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep61.triggered).toEqual([project.id])
    expect(invokedTurns).toHaveLength(1)
    expect(invokedTurns[0]!.newCustomerEvents.map(e => e.seq)).toEqual([61])
    expect(invokedTurns[0]!.promptText).toContain('Session Handoff Notice')
    expect(invokedTurns[0]!.promptText).toContain('Brand new customer reply at seq 61')

    const stateAfter61 = await readWatchState(workDir, project.id)
    expect(stateAfter61!.lastHandledSeq).toBe(61)
    expect(stateAfter61!.conversationId).toBe('conv_seeded_new')
  })

  it('enforces strict per-project in-flight lock, catches mid-turn customer messages on next poll, and redacts secrets on runner errors', async () => {
    const secretToken = 'ar_brg_never_print_me_12345'
    const server = new InMemoryContainerServer({ bridgeToken: secretToken })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-lock-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const workDir = path.join(tmpRoot, 'ar-work')

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_lock', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Lock & Coalesce Project' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    let releaseTurn1!: () => void
    let resolveTurn1Started!: () => void
    const turn1Started = new Promise<void>(resolve => {
      resolveTurn1Started = resolve
    })
    const turn1Gate = new Promise<void>(resolve => {
      releaseTurn1 = resolve
    })

    const calls: string[] = []
    const logs: string[] = []
    let failNext = false

    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'watch-lock-agent',
        workDir,
      }),
      baseRetryMs: 10,
      logToStdout: false,
      onLog: line => logs.push(line),
      runnerExecutor: async (req) => {
        calls.push(`${req.reason}:${req.newCustomerEvents.map(e => e.seq).join(',')}`)
        if (calls.length === 1) {
          resolveTurn1Started()
          await turn1Gate
          return { exitCode: 0, conversationId: 'conv_lock_1', durationMs: 25 }
        }
        if (failNext) {
          failNext = false
          return {
            exitCode: 1,
            conversationId: req.conversationId,
            durationMs: 10,
            stderrSummary: `Leaked Bearer ${secretToken} and raw ${secretToken}`,
            errorMessage: `Failed with token=${secretToken}`,
          }
        }
        return { exitCode: 0, conversationId: req.conversationId, durationMs: 10 }
      },
    })
    cleanups.push(() => daemon.stop())

    // Launch Turn 1 non-blocking
    const sweep1 = await daemon.pollOnce({ waitForRuns: false })
    expect(sweep1.triggered).toEqual([project.id])
    await turn1Started
    expect(daemon.getActiveRuns()).toEqual([project.id])

    // While Turn 1 is in-flight, customer sends a new message AND another poll fires
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_lock', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Arrived mid-turn!' }),
    })

    const overlappingSweep = await daemon.pollOnce({ waitForRuns: false })
    expect(overlappingSweep.skippedInFlight).toEqual([project.id])
    expect(overlappingSweep.triggered).toEqual([])
    expect(calls).toHaveLength(1)

    // Finish Turn 1, wait a tick for cleanup
    releaseTurn1()
    await new Promise(r => setTimeout(r, 30))
    expect(daemon.getActiveRuns()).toEqual([])

    // Next poll catches the mid-turn message; simulate a runner error with secret in stderr
    failNext = true
    const errorSweep = await daemon.pollOnce({ waitForRuns: true })
    expect(errorSweep.triggered).toEqual([project.id])
    const stateOnErr = await readWatchState(workDir, project.id)
    expect(stateOnErr!.lastRunStatus).toBe('error')
    expect(stateOnErr!.lastHandledSeq).toBe(0) // cursor NOT advanced on failed turn!
    expect(stateOnErr!.lastError).not.toContain(secretToken)

    // After short retry backoff, retries and succeeds!
    await new Promise(r => setTimeout(r, 25))
    const retrySweep = await daemon.pollOnce({ waitForRuns: true })
    expect(retrySweep.triggered).toEqual([project.id])
    const stateAfterRetry = await readWatchState(workDir, project.id)
    expect(stateAfterRetry!.lastRunStatus).toBe('ok')
    expect(stateAfterRetry!.lastHandledSeq).toBe(1)

    // Verify neither in-memory logs nor watch.log contain the secret token
    await daemon.flushLogs()
    const watchLog = await readFile(path.join(workDir, 'watch.log'), 'utf8')
    expect(watchLog).not.toContain(secretToken)
    expect(logs.join('\n')).not.toContain(secretToken)
  })

  it('executes `node cli.ts watch --once` end-to-end over real OS process without leaking AR_BRIDGE_TOKEN', async () => {
    const secretToken = 'ar_brg_cli_watch_once_secret_42'
    const server = new InMemoryContainerServer({ bridgeToken: secretToken })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-cli-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const workDir = path.join(tmpRoot, 'ar-work')
    const mockRunner = await createMockCliRunnerScript(tmpRoot)

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_cli', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'CLI Watch Once Project' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const cliPath = path.resolve(import.meta.dirname, '../src/cli.ts')
    const child = spawn(process.execPath, [cliPath, 'watch', '--once'], {
      env: {
        ...process.env,
        AR_BRIDGE_URL: baseUrl,
        AR_BRIDGE_TOKEN: secretToken,
        AR_AGENT_ID: 'cli-watch-once-agent',
        AR_WORK_DIR: workDir,
        AR_WATCH_RUNNER: 'custom',
        AR_WATCH_CUSTOM_CMD: mockRunner.customCmd,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8')
    })
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8')
    })

    const exitCode = await new Promise<number | null>(resolve => {
      child.once('exit', resolve)
    })

    expect(exitCode).toBe(0)
    expect(stdout).toContain('watch_started')
    expect(stdout).toContain('watch_once_complete')
    expect(stdout).not.toContain(secretToken)
    expect(stderr).not.toContain(secretToken)

    const state = await readWatchState(workDir, project.id)
    expect(state).not.toBeNull()
    expect(state!.conversationId).toBe(`conv_${project.id}_1`)
    expect(state!.turnCount).toBe(1)
  })

  it('immediately answers pre-existing unanswered customer messages on startup and skips completed/cancelled projects', async () => {
    const secretToken = 'ar_brg_terminal_unanswered_55'
    const server = new InMemoryContainerServer({ bridgeToken: secretToken })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-term-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const workDir = path.join(tmpRoot, 'ar-work')

    const bridgeClient = new AgentBridgeClient({
      baseUrl,
      token: secretToken,
      agentId: 'watch-term-agent',
    })

    // Project 1: already has agent event #1 followed by unanswered customer event #2
    const p1Res = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_t1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Has Unanswered Customer Reply' }),
    })
    const { project: p1 } = (await p1Res.json()) as { project: { id: string } }
    await bridgeClient.claimProject(p1.id, 300)
    await bridgeClient.postEvent(p1.id, {
      payload: { kind: 'text', body: 'Agent initial reply', format: 'plain', attachments: [] },
    })
    await fetch(`${baseUrl}/api/container/v1/projects/${p1.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_t1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Customer waiting before daemon started!' }),
    })

    // Project 2: completed project (customer accepted deliverables) -> must be skipped
    const p2Res = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_t2', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Completed Project' }),
    })
    const { project: p2 } = (await p2Res.json()) as { project: { id: string } }
    await bridgeClient.claimProject(p2.id, 300)
    const uploaded = await bridgeClient.uploadFile(p2.id, {
      area: 'deliverables',
      path: 'v1/final.txt',
      filename: 'final.txt',
      data: new Uint8Array(Buffer.from('done')),
    })
    const pub = await bridgeClient.publishDeliverables(p2.id, {
      version: 'v1',
      title: 'Final',
      summary: 'All done',
      files: [{ fileId: uploaded.file.id }],
    })
    const delivCardId = (pub.event.payload as { cardId: string }).cardId
    const acceptRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${p2.id}/cards/${delivCardId}/respond`,
      {
        method: 'POST',
        headers: { 'X-Subject': 'sub_t2', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'accept' }),
      },
    )
    expect(acceptRes.status).toBe(200)

    const triggeredProjects: string[] = []
    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'watch-term-agent',
        workDir,
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        triggeredProjects.push(req.project.id)
        return { exitCode: 0, conversationId: `conv_${req.project.id}`, durationMs: 5 }
      },
    })
    cleanups.push(() => daemon.stop())

    const sweep = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep.skippedTerminal).toContain(p2.id)
    expect(sweep.triggered).toEqual([p1.id])
    expect(triggeredProjects).toEqual([p1.id])
  })
})
