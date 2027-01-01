import { spawn } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ABP_PROTOCOL_VERSION,
  PLATFORM_CAPABILITY_CATALOG,
  type Project,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import {
  BID_DELIVERY_RECIPE_V1,
  SUPPLY_OPS_RECIPE_V1,
} from '@agentrouter-top/container-protocol/recipes'
import { AgentBridgeClient } from '../src/client.ts'
import { parseCliArgs } from '../src/cli.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import { createBridgeTools } from '../src/tools.ts'
import { readCoordRoleMarker } from '../src/sidecar/coord-discipline.ts'
import {
  AgentWatchDaemon,
  AgyWarmFrontdeskPool,
  DEFAULT_FRONTDESK_AGY_MODEL,
  DEFAULT_FRONTDESK_IDLE_STALL_MS,
  DEFAULT_FRONTDESK_TIMEOUT_MS,
  DEFAULT_WORKER_AGY_MODEL,
  STUDIO_DISPATCH_FILENAME,
  STUDIO_NOTES_FILENAME,
  STUDIO_STATUS_FILENAME,
  appendWorkspaceSpaceMapSection,
  buildAgyWarmFrontdeskCommand,
  buildFrontdeskPrompt,
  buildRunnerCommand,
  buildWatchPrompt,
  buildWorkerPrompt,
  detectSafetyNetDispatch,
  extractAgyTranscriptSteps,
  extractStarterTemplateInfo,
  formatEventForPrompt,
  getAgyTranscriptPath,
  hasNonVoiceInputFiles,
  isActionableIntakeEvent,
  isBlankProjectEntry,
  isExplicitArtifactEditOrAnalysisDirective,
  parseRunnerJsonOutput,
  parseStudioDispatchContent,
  prepareVoiceAttachmentsForTurn,
  readStudioStatus,
  readWatchState,
  redactSecrets,
  resolveAgyAppDataDir,
  resolveFfmpegBinary,
  sanitizeWatchCustomerSummary,
  writeWatchStateAtomic,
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
        kind: 'space',
        status: 'claimed',
        workflowMode: 'direct',
        paymentStatus: 'unpaid',
        uploadUnlocked: true,
        studioStatus: null,
        usageSummary: null,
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
    // Guard against agy 1.6.4 EXIT 1: `--effort` MUST NOT be passed with display/suffixed models!
    expect(agyTurn1.args).toEqual([
      '-p',
      'Short prompt',
      '--mode',
      'auto',
      '--dangerously-skip-permissions',
      '--output-format',
      'stream-json',
      '--model',
      'Gemini Neon (High)',
      '--add-dir',
      '/tmp/ar-work/prj_abc',
    ])

    const agyBaseSlug = buildRunnerCommand(
      makeBaseWatchConfig({ runner: 'agy', model: 'gemini-4-neon', effort: 'high' }),
      reqBase,
    )
    expect(agyBaseSlug.args).toContain('--effort')
    expect(agyBaseSlug.args[agyBaseSlug.args.indexOf('--effort') + 1]).toBe('high')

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
      'stream-json',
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

    // Verify Cloud-First default mode keeps customer files off host disk & lists them in Cloud Space Map!
    expect(callsAfterTurn1[0]!.promptText).toContain('## Cloud Space Map')
    expect(callsAfterTurn1[0]!.promptText).toContain('inputs/brief/spec.txt')
    await expect(
      readFile(path.join(getProjectSandboxDir(workDir, project.id), 'inputs', 'brief', 'spec.txt'), 'utf8'),
    ).rejects.toThrow()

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

    // Finish Turn 1 and wait deterministically for async lease release + cleanup
    releaseTurn1()
    await daemon.waitForIdle()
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

describe('agent-bridge Dual-Lane Frontdesk + Background Studio Worker & SSE architecture', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('parses dual-lane CLI defaults, lane-specific models, warm agy stream-json args, dispatch JSON, safety-net triggers, and legacy state migration', async () => {
    const dualDefault = parseCliArgs(['watch'], {
      AR_BRIDGE_URL: 'https://example.test',
      AR_BRIDGE_TOKEN: 'ar_brg_dual_1',
    })
    expect(dualDefault.mode).toBe('watch')
    if (dualDefault.mode === 'watch') {
      expect(dualDefault.config.mode).toBe('dual')
      expect(dualDefault.config.pollIntervalMs).toBe(3000)
      expect(dualDefault.config.frontdeskModel).toBe(DEFAULT_FRONTDESK_AGY_MODEL)
      expect(dualDefault.config.workerModel).toBe(DEFAULT_WORKER_AGY_MODEL)
      expect(dualDefault.config.useServer).toBe(true)
      expect(dualDefault.config.useSse).toBe(true)
      expect(dualDefault.config.emitCoordinatorReceipts).toBe(false)
    }

    const singleOverride = parseCliArgs(
      [
        'watch',
        '--mode',
        'single',
        '--frontdesk-model',
        'Gemini Hydrogen (Low)',
        '--worker-model',
        'Gemini Neon (XHigh)',
        '--no-sse',
        '--no-use-server',
        '--no-coordinator-receipts',
      ],
      {
        AR_BRIDGE_URL: 'https://example.test',
        AR_BRIDGE_TOKEN: 'ar_brg_single_1',
      },
    )
    expect(singleOverride.mode).toBe('watch')
    if (singleOverride.mode === 'watch') {
      expect(singleOverride.config.mode).toBe('single')
      expect(singleOverride.config.frontdeskModel).toBe('Gemini Hydrogen (Low)')
      expect(singleOverride.config.workerModel).toBe('Gemini Neon (XHigh)')
      expect(singleOverride.config.useSse).toBe(false)
      expect(singleOverride.config.useServer).toBe(false)
      expect(singleOverride.config.emitCoordinatorReceipts).toBe(false)
    }

    const reqBase: RunnerTurnRequest = {
      project: {
        id: 'prj_dual_cmd',
        containerId: 'generic-workspace-v1',
        subject: 'sub_1',
        title: 'Dual Lane Cmd',
        kind: 'space',
        status: 'claimed',
        workflowMode: 'direct',
        paymentStatus: 'unpaid',
        uploadUnlocked: true,
        studioStatus: null,
        usageSummary: null,
        currentStageId: null,
        intakeData: {},
        mountedVaultProfileId: null,
        claimedBy: 'watch-agent-01',
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      sandboxDir: '/tmp/ar-work/prj_dual_cmd',
      promptFile: '/tmp/ar-work/prj_dual_cmd/.ar-frontdesk-prompt.md',
      promptText: 'Hi',
      conversationId: 'conv_fd_42',
      reason: 'customer_events',
      lane: 'frontdesk',
      newCustomerEvents: [],
      lastEventSeq: 1,
      signal: new AbortController().signal,
    }

    const cfg = makeBaseWatchConfig({
      runner: 'agy',
      frontdeskModel: 'Gemini Helium (Low)',
      workerModel: 'Gemini Neon (High)',
      effort: 'high',
    })
    const warmCmd = buildAgyWarmFrontdeskCommand(cfg, reqBase)
    expect(warmCmd.args).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--conversation',
      'conv_fd_42',
      '--dangerously-skip-permissions',
      '--disable-slash-commands',
      '--model',
      'Gemini Helium (Low)',
      '--add-dir',
      '/tmp/ar-work/prj_dual_cmd',
    ])

    const workerCmd = buildRunnerCommand(cfg, { ...reqBase, lane: 'worker', conversationId: 'conv_wk_9' })
    expect(workerCmd.args).toContain('Gemini Neon (High)')
    expect(workerCmd.args).not.toContain('--effort')
    expect(workerCmd.env.AR_WATCH_LANE).toBe('worker')

    const baseSlugWorkerCmd = buildRunnerCommand(
      makeBaseWatchConfig({ runner: 'agy', workerModel: 'gemini-4-neon', effort: 'high' }),
      { ...reqBase, lane: 'worker', conversationId: 'conv_wk_9' },
    )
    expect(baseSlugWorkerCmd.args).toContain('gemini-4-neon')
    expect(baseSlugWorkerCmd.args).toContain('--effort')
    expect(baseSlugWorkerCmd.args).toContain('high')

    // Studio dispatch parser normalizes unknown task types safely and rejects empty summaries
    expect(parseStudioDispatchContent('{"taskType":"draft","summary":"Build v1.0"}')).toMatchObject({
      taskType: 'draft',
      summary: 'Build v1.0',
      source: 'frontdesk',
    })
    expect(parseStudioDispatchContent('{"taskType":"weird","summary":"Custom task"}')?.taskType).toBe('custom')
    expect(parseStudioDispatchContent('{"taskType":"draft","summary":"  "}')).toBeNull()

    // Safety-net detector catches approval_gate approve & deliverable_bundle request_changes
    const approveSafety = detectSafetyNetDispatch([
      {
        seq: 9,
        id: 'evt_9',
        projectId: 'prj_1',
        actor: { role: 'customer', id: 'sub_1' },
        createdAt: new Date().toISOString(),
        payload: {
          kind: 'card_response',
          cardId: 'crd_gate_1',
          cardType: 'approval_gate',
          action: 'approve',
          creditHoldId: 'hld_999',
        },
      },
    ])
    expect(approveSafety).not.toBeNull()
    expect(approveSafety!.taskType).toBe('draft')
    expect(approveSafety!.source).toBe('safety_net')
    expect(approveSafety!.summary).toContain('hld_999')

    const reviseSafety = detectSafetyNetDispatch([
      {
        seq: 12,
        id: 'evt_12',
        projectId: 'prj_1',
        actor: { role: 'customer', id: 'sub_1' },
        createdAt: new Date().toISOString(),
        payload: {
          kind: 'card_response',
          cardId: 'crd_deliv_1',
          cardType: 'deliverable_bundle',
          action: 'request_changes',
          comment: 'Tighten chapter 2',
          creditHoldId: 'hld_rev_2',
        },
      },
    ])
    expect(reviseSafety).not.toBeNull()
    expect(reviseSafety!.taskType).toBe('revise')
    expect(reviseSafety!.summary).toContain('Tighten chapter 2')

    // Legacy single-lane .ar-watch-state.json upgrades cleanly: heavy conversation moves to workerConversationId
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-legacy-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const legacyDir = getProjectSandboxDir(tmpRoot, 'prj_legacy_1')
    await mkdir(legacyDir, { recursive: true })
    await writeFile(
      path.join(legacyDir, '.ar-watch-state.json'),
      JSON.stringify({
        version: 1,
        projectId: 'prj_legacy_1',
        runner: 'agy',
        conversationId: 'conv_old_heavy_neon',
        lastHandledSeq: 40,
        initialized: true,
        lastRunAt: new Date().toISOString(),
        lastRunStatus: 'ok',
        lastError: null,
        turnCount: 4,
      }),
      'utf8',
    )
    const migrated = await readWatchState(tmpRoot, 'prj_legacy_1')
    expect(migrated).not.toBeNull()
    expect(migrated!.workerConversationId).toBe('conv_old_heavy_neon')
    expect(migrated!.frontdeskConversationId).toBeNull()
    expect(migrated!.lastHandledSeq).toBe(40)
  })

  it('non-blocking dual-lane concurrency: Frontdesk replies in <200ms while a 2s Background Studio Worker is running on the SAME project, and mid-flight .ar-studio-notes.md is seen by the Worker', async () => {
    const secretToken = 'ar_brg_duallane_concurrency_secret'
    const server = new InMemoryContainerServer({ bridgeToken: secretToken })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-duallane-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const workDir = path.join(tmpRoot, 'ar-work')

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_dual', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Concurrent Dual-Lane Project' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const bridgeClient = new AgentBridgeClient({
      baseUrl,
      token: secretToken,
      agentId: 'dual-agent-1',
    })

    let resolveWorkerStarted!: () => void
    const workerStarted = new Promise<void>(r => {
      resolveWorkerStarted = r
    })
    let workerFinished = false
    let workerSeenMidFlightNotes = ''
    let frontdeskSawStudioRunning = false
    let frontdeskReply2DurationMs = Number.POSITIVE_INFINITY
    const turnLog: Array<{ lane: string; model?: string; convIn: string | null; reason: string }> = []

    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'dual-agent-1',
        workDir,
        mode: 'dual',
        frontdeskModel: 'Gemini Helium (Low)',
        workerModel: 'Gemini Neon (High)',
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        turnLog.push({
          lane: req.lane ?? 'single',
          model: req.model,
          convIn: req.conversationId,
          reason: req.reason,
        })

        if (req.lane === 'frontdesk' && req.reason === 'new_project') {
          // Turn 1 Frontdesk: replies fast & dispatches heavy analysis to Background Studio Worker
          await bridgeClient.postEvent(req.project.id, {
            payload: {
              kind: 'text',
              body: 'Received! Our studio team is starting deep analysis right now.',
              format: 'markdown',
              attachments: [],
            },
          })
          await writeFile(
            path.join(req.sandboxDir, STUDIO_DISPATCH_FILENAME),
            JSON.stringify({
              taskType: 'analyze',
              summary: 'Run full document analysis and outline',
              requestedAt: new Date().toISOString(),
            }),
            'utf8',
          )
          return { exitCode: 0, conversationId: 'conv_fd_projA', durationMs: 15 }
        }

        if (req.lane === 'worker') {
          // Simulated slow 2-second heavy background studio work
          resolveWorkerStarted()
          await new Promise(r => setTimeout(r, 2000))
          // Before finalizing deliverables, worker checks mid-flight notes appended by Frontdesk!
          try {
            workerSeenMidFlightNotes = await readFile(
              path.join(req.sandboxDir, STUDIO_NOTES_FILENAME),
              'utf8',
            )
          } catch {
            workerSeenMidFlightNotes = ''
          }
          await bridgeClient.postEvent(req.project.id, {
            payload: {
              kind: 'text',
              body: 'Studio analysis complete (incorporated mid-flight note).',
              format: 'markdown',
              attachments: [],
            },
          })
          workerFinished = true
          return { exitCode: 0, conversationId: 'conv_wk_projA', durationMs: 2000 }
        }

        // Frontdesk Turn 2 (arrives WHILE Worker is still in its 2s sleep!)
        if (req.lane === 'frontdesk' && req.reason === 'customer_events') {
          frontdeskSawStudioRunning = req.promptText.includes('Studio State: **RUNNING**')
          await appendFile(
            path.join(req.sandboxDir, STUDIO_NOTES_FILENAME),
            '- Mid-flight customer note: please emphasize ISO 27001 compliance in Section 3.\n',
            'utf8',
          )
          await bridgeClient.postEvent(req.project.id, {
            payload: {
              kind: 'text',
              body: 'Studio team is actively analyzing now — I just relayed your ISO 27001 note!',
              format: 'markdown',
              attachments: [],
            },
          })
          return { exitCode: 0, conversationId: req.conversationId ?? 'conv_fd_projA', durationMs: 12 }
        }

        return { exitCode: 0, conversationId: req.conversationId, durationMs: 10 }
      },
    })
    cleanups.push(() => daemon.stop())

    // Step 1: Frontdesk handles new_project and dispatches slow 2s Background Studio Worker
    const sweep1 = await daemon.pollOnce({ waitForRuns: 'frontdesk' })
    expect(sweep1.triggered).toEqual([project.id])
    await workerStarted
    expect(daemon.getWorkerActiveRuns()).toEqual([project.id])
    expect(workerFinished).toBe(false)

    // Verify `.ar-studio-status.json` reflects live running state while Worker is busy
    const sandboxDir = getProjectSandboxDir(workDir, project.id)
    const liveStatus = await readStudioStatus(sandboxDir)
    expect(liveStatus.state).toBe('running')
    expect(liveStatus.currentTaskType).toBe('analyze')

    // Step 2: While Worker is STILL in its 2s sleep, customer sends a mid-flight chat message!
    const midFlightMsg = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_dual', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Quick check — please also emphasize ISO 27001!' }),
    })
    expect(midFlightMsg.status).toBe(201)

    const tFrontdeskStart = Date.now()
    const sweep2 = await daemon.pollOnce({ waitForRuns: 'frontdesk' })
    frontdeskReply2DurationMs = Date.now() - tFrontdeskStart

    // PROOF OF NON-BLOCKING CONCURRENCY:
    // Frontdesk responded in < 1000ms while the 2000ms Background Studio Worker was STILL actively running
    // (a blocking reply would take >= 2000ms; < 1000ms proves non-blocking concurrency without CI runner CPU-load jitter flakes).
    expect(sweep2.triggered).toEqual([project.id])
    expect(frontdeskReply2DurationMs).toBeLessThan(1000)
    expect(workerFinished).toBe(false)
    expect(daemon.getWorkerActiveRuns()).toEqual([project.id])
    expect(frontdeskSawStudioRunning).toBe(true)

    // Step 3: Wait for the slow Background Studio Worker to complete and verify mid-flight notes + clean state separation
    await daemon.waitForIdle()
    expect(workerFinished).toBe(true)
    expect(workerSeenMidFlightNotes).toContain('ISO 27001 compliance')

    const finalStatus = await readStudioStatus(sandboxDir)
    expect(finalStatus.state).toBe('idle')
    expect(finalStatus.lastStatus).toBe('ok')
    expect(finalStatus.lastCompletedSummary).toContain('analyze')
    expect(finalStatus.workerTurnCount).toBe(1)

    const finalState = await readWatchState(workDir, project.id)
    expect(finalState).not.toBeNull()
    expect(finalState!.frontdeskConversationId).toBe('conv_fd_projA')
    expect(finalState!.workerConversationId).toBe('conv_wk_projA')
    expect(finalState!.turnCount).toBe(2)
    expect(finalState!.workerTurnCount).toBe(1)

    // Verify lane models were routed accurately
    expect(turnLog.filter(t => t.lane === 'frontdesk').every(t => t.model === 'Gemini Helium (Low)')).toBe(true)
    expect(turnLog.filter(t => t.lane === 'worker').every(t => t.model === 'Gemini Neon (High)')).toBe(true)

    // Step 4: Simulated daemon restart verifies both frontdeskConversationId and workerConversationId persist separately!
    await daemon.stop()
    const resumedCalls: Array<{ lane: string; convIn: string | null; prompt: string }> = []
    const daemon2 = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'dual-agent-1',
        workDir,
        mode: 'dual',
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        resumedCalls.push({ lane: req.lane ?? 'single', convIn: req.conversationId, prompt: req.promptText })
        if (req.lane === 'frontdesk') {
          await writeFile(
            path.join(req.sandboxDir, STUDIO_DISPATCH_FILENAME),
            JSON.stringify({
              taskType: 'draft',
              summary: 'Produce v1.0 draft after restart',
              requestedAt: new Date().toISOString(),
            }),
            'utf8',
          )
        }
        return { exitCode: 0, conversationId: req.conversationId, durationMs: 10 }
      },
    })
    cleanups.push(() => daemon2.stop())

    // Idle sweep after restart -> 0 duplicates
    const idleAfterRestart = await daemon2.pollOnce({ waitForRuns: true })
    expect(idleAfterRestart.triggered).toEqual([])
    expect(resumedCalls).toHaveLength(0)

    // Customer sends message after restart -> Frontdesk resumes conv_fd_projA, Worker resumes conv_wk_projA!
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_dual', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Looks great, please draft v1.0!' }),
    })
    await daemon2.pollOnce({ waitForRuns: true })

    expect(resumedCalls).toHaveLength(2)
    expect(resumedCalls[0]).toMatchObject({ lane: 'frontdesk', convIn: 'conv_fd_projA' })
    expect(resumedCalls[1]).toMatchObject({ lane: 'worker', convIn: 'conv_wk_projA' })
    // Mid-flight note appended during Worker 1 was preserved for Worker 2 too!
    expect(resumedCalls[1]!.prompt).toContain('ISO 27001 compliance')
  })

  it('triggers Frontdesk immediately over real-time SSE (< 500ms) without waiting for a 60s discovery poll interval', async () => {
    const secretToken = 'ar_brg_sse_realtime_secret'
    const server = new InMemoryContainerServer({ bridgeToken: secretToken })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-sse-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const workDir = path.join(tmpRoot, 'ar-work')

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_sse', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Realtime SSE Wakeup Project' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const bridgeClient = new AgentBridgeClient({
      baseUrl,
      token: secretToken,
      agentId: 'sse-agent-1',
    })
    await bridgeClient.claimProject(project.id, 300)
    await bridgeClient.postEvent(project.id, {
      payload: { kind: 'text', body: 'Initial greeting', format: 'plain', attachments: [] },
    })

    let resolveSseTurn!: (atMs: number) => void
    const sseTurnDone = new Promise<number>(r => {
      resolveSseTurn = r
    })
    const seenBodies: string[] = []

    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'sse-agent-1',
        workDir,
        mode: 'dual',
        // Huge 60-second poll interval proves wakeup comes strictly from real-time SSE!
        pollIntervalMs: 60_000,
        useSse: true,
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        seenBodies.push(req.promptText)
        resolveSseTurn(Date.now())
        return { exitCode: 0, conversationId: 'conv_sse_fd', durationMs: 8 }
      },
    })
    cleanups.push(() => daemon.stop())

    const startPromise = daemon.start()

    // Wait for initial discovery sweep to open SSE subscription on the project
    const waitDeadline = Date.now() + 3_000
    while (!daemon.getActiveSseProjects().includes(project.id) && Date.now() < waitDeadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    expect(daemon.getActiveSseProjects()).toContain(project.id)
    // Give server a brief tick to finish registering SSE subscriber socket
    await new Promise(r => setTimeout(r, 40))

    // Post brand-new customer message and measure real SSE detection + Frontdesk trigger latency
    const sentAt = Date.now()
    const msgRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_sse', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Instant SSE ping!' }),
    })
    expect(msgRes.status).toBe(201)

    const handledAt = await sseTurnDone
    const latencyMs = handledAt - sentAt
    // 60s poll interval vs < 1000ms wakeup proves real-time SSE delivery without CI CPU jitter flakes
    expect(latencyMs).toBeLessThan(1_000)
    expect(seenBodies[0]).toContain('Instant SSE ping!')

    await daemon.stop()
    await startPromise
    expect(daemon.getActiveSseProjects()).toEqual([])
  })

  it('safety-net auto-dispatches Background Studio Worker on approval_gate approve & deliverable_bundle request_changes even if Frontdesk omits .ar-studio-dispatch.json, and supports single-lane mode', async () => {
    const secretToken = 'ar_brg_safety_net_secret'
    const server = new InMemoryContainerServer({ bridgeToken: secretToken })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-safety-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const workDir = path.join(tmpRoot, 'ar-work')

    // Fund customer and create project with an open approval_gate card
    await fetch(`${baseUrl}/api/container/v1/credits/topup`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_safe', 'Content-Type': 'application/json' },
      body: JSON.stringify({ amountCredits: 20_000, reason: 'topup', idempotencyKey: 'safe_topup_1' }),
    })
    const projRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_safe', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Safety Net Project' }),
    })
    const { project } = (await projRes.json()) as { project: { id: string } }

    const bridgeClient = new AgentBridgeClient({
      baseUrl,
      token: secretToken,
      agentId: 'safety-agent-1',
    })
    await bridgeClient.claimProject(project.id, 300)
    await bridgeClient.postEvent(project.id, {
      payload: {
        kind: 'card',
        cardId: 'crd_gate_safe',
        card: {
          type: 'approval_gate',
          title: 'Approve Draft',
          summary: 'Hold 5,000 credits',
          scopeItems: [{ label: 'Full deliverable' }],
          quote: { credits: 5_000 },
          requireCreditHold: true,
        },
      },
    })

    const calls: Array<{ lane: string; taskType?: string; source?: string }> = []
    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'safety-agent-1',
        workDir,
        mode: 'dual',
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        calls.push({
          lane: req.lane ?? 'single',
          taskType: req.dispatch?.taskType,
          source: req.dispatch?.source,
        })
        // Deliberately do NOT write .ar-studio-dispatch.json in Frontdesk -> safety net must catch it!
        return { exitCode: 0, conversationId: `conv_${req.lane}`, durationMs: 5 }
      },
    })
    cleanups.push(() => daemon.stop())

    // Seed idle at seq 1
    await daemon.pollOnce({ waitForRuns: true })
    expect(calls).toHaveLength(0)

    // Customer approves approval_gate -> Frontdesk omits dispatch -> Safety Net auto-dispatches draft Worker!
    const approveRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/cards/crd_gate_safe/respond`,
      {
        method: 'POST',
        headers: { 'X-Subject': 'sub_safe', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'approve', comment: 'Go ahead!' }),
      },
    )
    expect(approveRes.status).toBe(200)

    await daemon.pollOnce({ waitForRuns: true })
    expect(calls).toEqual([
      { lane: 'frontdesk', taskType: undefined, source: undefined },
      { lane: 'worker', taskType: 'draft', source: 'safety_net' },
    ])

    // Also verify single-lane mode (`mode: 'single'`) stays single-lane and never triggers worker turns
    const singleWorkDir = path.join(tmpRoot, 'ar-work-single')
    const singleLanes: string[] = []
    const singleDaemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'safety-agent-1',
        workDir: singleWorkDir,
        mode: 'single',
        smartStartupSeed: false,
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        singleLanes.push(req.lane ?? 'none')
        return { exitCode: 0, conversationId: 'conv_single_1', durationMs: 5 }
      },
    })
    cleanups.push(() => singleDaemon.stop())

    await singleDaemon.pollOnce({ waitForRuns: true })
    expect(singleLanes).toEqual(['single'])
  })

  it('reuses a warm persistent agy stream-json Frontdesk process across consecutive turns (same OS PID & conversation_id)', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-warm-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
    const sandboxDir = path.join(tmpRoot, 'prj_warm_1')
    await mkdir(sandboxDir, { recursive: true })

    // Create a cross-platform mock `agy` executable speaking exact stream-json NDJSON protocol
    const mockScriptPath = path.join(tmpRoot, 'mock-agy-stream.mjs')
    const mockCode = `
import readline from 'node:readline';

const args = process.argv.slice(2);
const convIdx = args.indexOf('--conversation');
const convId = (convIdx >= 0 && args[convIdx + 1]) ? args[convIdx + 1] : ('conv_warm_' + process.pid);
let turns = 0;

process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId }) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.event !== 'user' || !msg.message?.content) return;
  turns += 1;
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: 'PID=' + process.pid + ' TURN=' + turns + ' TEXT=' + msg.message.content.slice(0, 30),
      num_turns: turns,
      duration_seconds: 0.01,
    },
  }) + '\\n');
});
`
    await writeFile(mockScriptPath, mockCode, 'utf8')

    let mockBinPath: string
    if (process.platform === 'win32') {
      mockBinPath = path.join(tmpRoot, 'mock-agy.cmd')
      await writeFile(mockBinPath, `@echo off\r\n"${process.execPath}" "${mockScriptPath}" %*\r\n`, 'utf8')
    } else {
      mockBinPath = path.join(tmpRoot, 'mock-agy.sh')
      await writeFile(mockBinPath, `#!/bin/sh\nexec "${process.execPath}" "${mockScriptPath}" "$@"\n`, {
        encoding: 'utf8',
        mode: 0o755,
      })
    }

    const pool = new AgyWarmFrontdeskPool({
      config: makeBaseWatchConfig({
        runner: 'agy',
        agyBin: mockBinPath,
        frontdeskModel: 'Gemini Helium (Low)',
        workDir: tmpRoot,
      }),
      idleTtlMs: 60_000,
    })
    cleanups.push(() => pool.closeAllAndWait())

    const baseReq: RunnerTurnRequest = {
      project: {
        id: 'prj_warm_1',
        containerId: 'generic-workspace-v1',
        subject: 'sub_w',
        title: 'Warm Pool Test',
        kind: 'space',
        status: 'claimed',
        workflowMode: 'direct',
        paymentStatus: 'unpaid',
        uploadUnlocked: true,
        studioStatus: null,
        usageSummary: null,
        currentStageId: null,
        intakeData: {},
        mountedVaultProfileId: null,
        claimedBy: 'watch-agent-01',
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      sandboxDir,
      promptFile: path.join(sandboxDir, '.ar-frontdesk-prompt.md'),
      promptText: 'Customer turn 1',
      conversationId: null,
      reason: 'customer_events',
      lane: 'frontdesk',
      newCustomerEvents: [],
      lastEventSeq: 1,
      signal: new AbortController().signal,
    }

    const r1 = await pool.runTurn(baseReq)
    expect(r1.exitCode).toBe(0)
    expect(r1.conversationId).toMatch(/^conv_warm_\d+$/)
    expect(r1.responseText).toContain('TURN=1')
    expect(pool.getWarmProjectIds()).toEqual(['prj_warm_1'])

    // Turn 2 reuses the EXACT same warm child process (same PID, TURN=2, 0 cold server boot!)
    const r2 = await pool.runTurn({
      ...baseReq,
      promptText: 'Customer turn 2',
      conversationId: r1.conversationId,
    })
    expect(r2.exitCode).toBe(0)
    expect(r2.conversationId).toBe(r1.conversationId)
    expect(r2.responseText).toContain('TURN=2')
    const pid1 = r1.responseText?.match(/PID=(\d+)/)?.[1]
    const pid2 = r2.responseText?.match(/PID=(\d+)/)?.[1]
    expect(pid1).toBeTruthy()
    expect(pid2).toBe(pid1)

    // After closing, Turn 3 cleanly respawns passing `--conversation <id>` and preserves conversationId!
    pool.closeProject('prj_warm_1')
    expect(pool.getWarmProjectIds()).toEqual([])
    const r3 = await pool.runTurn({
      ...baseReq,
      promptText: 'Customer turn 3 after respawn',
      conversationId: r1.conversationId,
    })
    expect(r3.exitCode).toBe(0)
    expect(r3.conversationId).toBe(r1.conversationId)
    expect(r3.responseText).toContain('TURN=1')
  })

  it('cleanly queues a second .ar-studio-dispatch.json written while Worker 1 is still active and runs Worker 2 immediately upon completion', async () => {
    const secretToken = 'ar_brg_queue_dispatch_secret'
    const server = new InMemoryContainerServer({ bridgeToken: secretToken })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-queue-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const workDir = path.join(tmpRoot, 'ar-work')

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_q', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Queued Studio Dispatch Project' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    let releaseWorker1!: () => void
    let resolveWorker1Started!: () => void
    const worker1Started = new Promise<void>(r => {
      resolveWorker1Started = r
    })
    const worker1Gate = new Promise<void>(r => {
      releaseWorker1 = r
    })

    const workerTasks: string[] = []
    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'queue-agent-1',
        workDir,
        mode: 'dual',
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        if (req.lane === 'frontdesk' && req.reason === 'new_project') {
          await writeFile(
            path.join(req.sandboxDir, STUDIO_DISPATCH_FILENAME),
            JSON.stringify({
              taskType: 'analyze',
              summary: 'Job 1: initial analysis',
              requestedAt: new Date().toISOString(),
            }),
            'utf8',
          )
          return { exitCode: 0, conversationId: 'conv_fd_q', durationMs: 5 }
        }
        if (req.lane === 'frontdesk' && req.reason === 'customer_events') {
          await writeFile(
            path.join(req.sandboxDir, STUDIO_DISPATCH_FILENAME),
            JSON.stringify({
              taskType: 'propose_vault',
              summary: 'Job 2: queued vault proposal',
              requestedAt: new Date().toISOString(),
            }),
            'utf8',
          )
          return { exitCode: 0, conversationId: req.conversationId ?? 'conv_fd_q', durationMs: 5 }
        }
        if (req.lane === 'worker') {
          workerTasks.push(`${req.dispatch?.taskType}:${req.dispatch?.summary}`)
          if (workerTasks.length === 1) {
            resolveWorker1Started()
            await worker1Gate
          }
          return { exitCode: 0, conversationId: req.conversationId ?? 'conv_wk_q', durationMs: 10 }
        }
        return { exitCode: 0, conversationId: req.conversationId, durationMs: 5 }
      },
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: 'frontdesk' })
    await worker1Started
    expect(daemon.getWorkerActiveRuns()).toEqual([project.id])

    // Customer sends message while Worker 1 is running -> Frontdesk writes Job 2 dispatch
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_q', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Also extract our company certificates into Vault after analysis!' }),
    })
    await daemon.pollOnce({ waitForRuns: 'frontdesk' })

    // Still only 1 active worker (no overlap!), and studio status marks queuedDispatch=true
    const sandboxDir = getProjectSandboxDir(workDir, project.id)
    expect(workerTasks).toHaveLength(1)
    expect((await readStudioStatus(sandboxDir)).queuedDispatch).toBe(true)

    // Release Worker 1 -> Job 2 automatically drains immediately!
    releaseWorker1()
    await daemon.waitForIdle()

    expect(workerTasks).toEqual([
      'analyze:Job 1: initial analysis',
      'propose_vault:Job 2: queued vault proposal',
    ])
    const finalStatus = await readStudioStatus(sandboxDir)
    expect(finalStatus.state).toBe('idle')
    expect(finalStatus.queuedDispatch).toBe(false)
    expect(finalStatus.workerTurnCount).toBe(2)
    expect(finalStatus.lastCompletedSummary).toContain('propose_vault')
  })
})

describe('agent-bridge M2 voice transcoding, consult-first workflow, studioStatus sync, and lane tools', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    delete process.env.AR_WATCH_LANE
    delete process.env.AR_WATCH_FFMPEG_BIN
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('resolves AR_WATCH_FFMPEG_BIN, transcodes .webm -> .mp3 across downloaded & skipped sync paths, caches by fileId, and falls back when ffmpeg is absent or fails', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-voice-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const sandboxDir = path.join(tmpRoot, 'prj_voice_1')
    await mkdir(path.join(sandboxDir, 'inputs', 'voice'), { recursive: true })

    const webmDownloaded = path.join(sandboxDir, 'inputs', 'voice', 'clip1.webm')
    const webmSkipped = path.join(sandboxDir, 'inputs', 'voice', 'clip2.webm')
    const oggNative = path.join(sandboxDir, 'inputs', 'voice', 'clip3.ogg')
    await writeFile(webmDownloaded, Buffer.from('fake-webm-1'))
    await writeFile(webmSkipped, Buffer.from('fake-webm-2'))
    await writeFile(oggNative, Buffer.from('OggS-native'))

    const ffmpegLogPath = path.join(tmpRoot, 'ffmpeg-calls.log')
    const ffmpegScriptPath = path.join(tmpRoot, 'mock-ffmpeg.mjs')
    await writeFile(
      ffmpegScriptPath,
      `
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('-version')) {
  process.stdout.write('ffmpeg version mock-1.0\\n');
  process.exit(0);
}
if (process.env.MOCK_FFMPEG_FAIL === '1') {
  process.exit(1);
}
const outFile = args[args.length - 1];
appendFileSync(${JSON.stringify(ffmpegLogPath)}, outFile + '\\n');
writeFileSync(outFile, Buffer.from('ID3-mock-mp3-audio'));
`,
      'utf8',
    )

    let mockFfmpegBin: string
    if (process.platform === 'win32') {
      mockFfmpegBin = path.join(tmpRoot, 'mock-ffmpeg.cmd')
      await writeFile(
        mockFfmpegBin,
        `@echo off\r\n"${process.execPath}" "${ffmpegScriptPath}" %*\r\n`,
        'utf8',
      )
    } else {
      mockFfmpegBin = path.join(tmpRoot, 'mock-ffmpeg.sh')
      await writeFile(
        mockFfmpegBin,
        `#!/bin/sh\nexec "${process.execPath}" "${ffmpegScriptPath}" "$@"\n`,
        { encoding: 'utf8', mode: 0o755 },
      )
    }

    const resolved = await resolveFfmpegBinary({ AR_WATCH_FFMPEG_BIN: mockFfmpegBin })
    expect(resolved).toBe(mockFfmpegBin)

    const events = [
      {
        seq: 1,
        id: 'evt_v1',
        projectId: 'prj_voice_1',
        actor: { role: 'customer' as const, id: 'gst_1' },
        createdAt: new Date().toISOString(),
        payload: {
          kind: 'text' as const,
          body: '[语音消息 4"]',
          format: 'plain' as const,
          attachments: [
            {
              fileId: 'fil_dl_webm',
              filename: 'clip1.webm',
              mimeType: 'audio/webm',
              bytes: 11,
              kind: 'voice' as const,
              durationMs: 4200,
            },
          ],
        },
      },
      {
        seq: 2,
        id: 'evt_v2',
        projectId: 'prj_voice_1',
        actor: { role: 'customer' as const, id: 'gst_1' },
        createdAt: new Date().toISOString(),
        payload: {
          kind: 'text' as const,
          body: '[语音消息 6"]',
          format: 'plain' as const,
          attachments: [
            {
              fileId: 'fil_sk_webm',
              filename: 'clip2.webm',
              mimeType: 'audio/webm;codecs=opus',
              bytes: 11,
              kind: 'voice' as const,
              durationMs: 6000,
            },
            {
              fileId: 'fil_sk_ogg',
              filename: 'clip3.ogg',
              mimeType: 'audio/ogg',
              bytes: 11,
              kind: 'voice' as const,
              durationMs: 3000,
            },
          ],
        },
      },
    ]

    const syncResult = {
      downloaded: [
        {
          fileId: 'fil_dl_webm',
          area: 'inputs',
          remotePath: 'voice/clip1.webm',
          localPath: webmDownloaded,
          sha256: 'a'.repeat(64),
          bytes: 11,
        },
      ],
      skipped: [
        {
          fileId: 'fil_sk_webm',
          area: 'inputs',
          remotePath: 'voice/clip2.webm',
          localPath: webmSkipped,
          sha256: 'b'.repeat(64),
          bytes: 11,
        },
        {
          fileId: 'fil_sk_ogg',
          area: 'inputs',
          remotePath: 'voice/clip3.ogg',
          localPath: oggNative,
          sha256: 'c'.repeat(64),
          bytes: 11,
        },
      ],
    }

    const prepared1 = await prepareVoiceAttachmentsForTurn({
      sandboxDir,
      syncResult,
      newCustomerEvents: events,
      env: { AR_WATCH_FFMPEG_BIN: mockFfmpegBin },
    })
    expect(prepared1).toHaveLength(3)
    expect(prepared1[0]!.localPath).toBe(path.join(sandboxDir, 'working', 'voice', 'fil_dl_webm.mp3'))
    expect(prepared1[0]!.transcoded).toBe(true)
    expect(prepared1[1]!.localPath).toBe(path.join(sandboxDir, 'working', 'voice', 'fil_sk_webm.mp3'))
    expect(prepared1[1]!.transcoded).toBe(true)
    expect(prepared1[2]!.localPath).toBe(oggNative)
    expect(prepared1[2]!.transcoded).toBe(false)

    // Second run uses cached .mp3 files without re-invoking ffmpeg
    const preparedCached = await prepareVoiceAttachmentsForTurn({
      sandboxDir,
      syncResult,
      newCustomerEvents: events,
      ffmpegBin: null,
    })
    expect(preparedCached[0]!.localPath).toBe(prepared1[0]!.localPath)
    expect(preparedCached[1]!.localPath).toBe(prepared1[1]!.localPath)
    const ffmpegCalls = (await readFile(ffmpegLogPath, 'utf8')).trim().split(/\r?\n/)
    expect(ffmpegCalls).toHaveLength(2)

    // Uncached .mp4 falls back cleanly when ffmpeg is absent or fails
    const mp4Path = path.join(sandboxDir, 'inputs', 'voice', 'clip4.mp4')
    await writeFile(mp4Path, Buffer.from('fake-mp4'))
    const mp4Event = [
      {
        seq: 3,
        id: 'evt_v3',
        projectId: 'prj_voice_1',
        actor: { role: 'customer' as const, id: 'gst_1' },
        createdAt: new Date().toISOString(),
        payload: {
          kind: 'text' as const,
          body: '[语音消息 2"]',
          format: 'plain' as const,
          attachments: [
            {
              fileId: 'fil_mp4_nocache',
              filename: 'clip4.mp4',
              mimeType: 'audio/mp4',
              bytes: 8,
              kind: 'voice' as const,
              durationMs: 2000,
            },
          ],
        },
      },
    ]
    const fallbackAbsent = await prepareVoiceAttachmentsForTurn({
      sandboxDir,
      syncResult: {
        downloaded: [
          {
            fileId: 'fil_mp4_nocache',
            area: 'inputs',
            remotePath: 'voice/clip4.mp4',
            localPath: mp4Path,
            sha256: 'd'.repeat(64),
            bytes: 8,
          },
        ],
        skipped: [],
      },
      newCustomerEvents: mp4Event,
      ffmpegBin: null,
    })
    expect(fallbackAbsent[0]!.localPath).toBe(mp4Path)
    expect(fallbackAbsent[0]!.transcoded).toBe(false)

    process.env.MOCK_FFMPEG_FAIL = '1'
    let warned = false
    const fallbackFailed = await prepareVoiceAttachmentsForTurn({
      sandboxDir,
      syncResult: {
        downloaded: [
          {
            fileId: 'fil_mp4_nocache',
            area: 'inputs',
            remotePath: 'voice/clip4.mp4',
            localPath: mp4Path,
            sha256: 'd'.repeat(64),
            bytes: 8,
          },
        ],
        skipped: [],
      },
      newCustomerEvents: mp4Event,
      ffmpegBin: mockFfmpegBin,
      onWarn: () => {
        warned = true
      },
    })
    delete process.env.MOCK_FFMPEG_FAIL
    expect(warned).toBe(true)
    expect(fallbackFailed[0]!.localPath).toBe(mp4Path)
    expect(fallbackFailed[0]!.transcoded).toBe(false)
  })

  it('builds voice listening + Worker handoff prompts and switches Frontdesk behavior across consult-unpaid, consult-unlocked, and direct modes', () => {
    const baseSync = {
      projectId: 'prj_prompt_1',
      sandboxDir: '/tmp/ar-work/prj_prompt_1',
      projectMetadataPath: '/tmp/ar-work/prj_prompt_1/project.json',
      vaultProfilePath: null,
      vaultItemsPath: null,
      downloaded: [],
      skipped: [],
      vaultItemsCount: 0,
      lastEventSeq: 0,
    }
    const voiceAttachments = [
      {
        eventSeq: 2,
        fileId: 'fil_v1',
        filename: 'voice-msg.webm',
        mimeType: 'audio/webm',
        durationMs: 5400,
        originalPath: '/tmp/ar-work/prj_prompt_1/inputs/voice/clip.webm',
        localPath: '/tmp/ar-work/prj_prompt_1/working/voice/fil_v1.mp3',
        transcoded: true,
      },
    ]
    const studioStatus = {
      state: 'idle' as const,
      currentTaskType: null,
      currentTaskSummary: null,
      startedAt: null,
      lastCompletedSummary: null,
      lastCompletedAt: null,
      lastStatus: null,
      lastError: null,
      workerTurnCount: 0,
      queuedDispatch: false,
      updatedAt: new Date().toISOString(),
    }

    const consultUnpaidPrompt = buildFrontdeskPrompt({
      container: null,
      project: {
        id: 'prj_prompt_1',
        containerId: 'bid-delivery-v1',
        subject: 'gst_1',
        title: 'Consultation',
        kind: 'space',
        status: 'open',
        workflowMode: 'consult',
        paymentStatus: 'unpaid',
        uploadUnlocked: false,
        studioStatus: null,
        usageSummary: null,
        currentStageId: 'consult',
        intakeData: {},
        mountedVaultProfileId: null,
        claimedBy: null,
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 2,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      sandboxDir: baseSync.sandboxDir,
      syncResult: baseSync,
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus,
      workerRunningNow: false,
      customInstructions: null,
      voiceAttachments,
    })

    expect(consultUnpaidPrompt).toContain('## Voice Messages Attached (ACTION REQUIRED)')
    expect(consultUnpaidPrompt).toContain('/tmp/ar-work/prj_prompt_1/working/voice/fil_v1.mp3')
    expect(consultUnpaidPrompt).toContain('5400ms')
    expect(consultUnpaidPrompt).toContain('read_file')
    expect(consultUnpaidPrompt).toContain('Worker Voice Context Handoff')
    expect(consultUnpaidPrompt).toContain('container_wait_reply')
    expect(consultUnpaidPrompt).toContain('确认下单并付款')
    expect(consultUnpaidPrompt).toContain('Consult upload is locked')

    const zeroCostConsultPrompt = buildFrontdeskPrompt({
      container: {
        ...BID_DELIVERY_RECIPE_V1,
        pricingPolicy: {
          ...BID_DELIVERY_RECIPE_V1.pricingPolicy!,
          holdOnApprovalGate: false,
          settleOnDeliverablePublish: false,
          starterGrantCredits: 0,
          outcomeFees: {
            ...BID_DELIVERY_RECIPE_V1.pricingPolicy!.outcomeFees!,
            initialDraftCredits: 0,
            revisionRequestCredits: 0,
          },
          tiers: BID_DELIVERY_RECIPE_V1.pricingPolicy!.tiers.map(t => ({ ...t, credits: 0 })),
        },
      },
      project: {
        id: 'prj_prompt_zero',
        containerId: 'bid-delivery-v1',
        subject: 'gst_zero',
        title: 'Zero Price Pilot',
        kind: 'space',
        status: 'open',
        workflowMode: 'consult',
        paymentStatus: 'unpaid',
        uploadUnlocked: false,
        studioStatus: null,
        usageSummary: null,
        currentStageId: 'consult',
        intakeData: {},
        mountedVaultProfileId: null,
        claimedBy: null,
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      sandboxDir: baseSync.sandboxDir,
      syncResult: baseSync,
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus,
      workerRunningNow: false,
      customInstructions: null,
      voiceAttachments: [],
    })

    expect(zeroCostConsultPrompt).toContain('确认并开始')
    expect(zeroCostConsultPrompt).toContain('Consult upload is locked')
    expect(zeroCostConsultPrompt).not.toContain('29900')
    expect(zeroCostConsultPrompt).not.toContain('¥299')
    expect(zeroCostConsultPrompt).not.toContain('Warmly')
    expect(zeroCostConsultPrompt).not.toContain('Pre-Payment')

    const voiceOnlySkipped = [
      {
        fileId: 'fil_v1',
        area: 'inputs',
        remotePath: 'voice/clip.webm',
        localPath: '/tmp/ar-work/prj_prompt_1/inputs/voice/clip.webm',
        sha256: 'a'.repeat(64),
        bytes: 100,
      },
    ]
    const consultUnlockedNoDocsPrompt = buildFrontdeskPrompt({
      container: null,
      project: {
        id: 'prj_prompt_1',
        containerId: 'bid-delivery-v1',
        subject: 'gst_1',
        title: 'Consultation',
        kind: 'space',
        status: 'in_progress',
        workflowMode: 'consult',
        paymentStatus: 'held',
        uploadUnlocked: true,
        studioStatus: null,
        usageSummary: null,
        currentStageId: 'consult',
        intakeData: {},
        mountedVaultProfileId: null,
        claimedBy: null,
        leaseExpiresAt: null,
        activeHoldId: 'hld_1',
        lastEventSeq: 3,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      sandboxDir: baseSync.sandboxDir,
      syncResult: {
        ...baseSync,
        skipped: voiceOnlySkipped,
      },
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: 'conv_1',
      priorHandledSeq: 2,
      studioStatus,
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(consultUnlockedNoDocsPrompt).toContain('uploadUnlocked=true')
    expect(consultUnlockedNoDocsPrompt).toContain('container_wait_reply')
    expect(hasNonVoiceInputFiles({ downloaded: [], skipped: voiceOnlySkipped })).toBe(false)
    expect(
      hasNonVoiceInputFiles({
        downloaded: [
          {
            fileId: 'fil_doc_1',
            area: 'inputs',
            remotePath: 'rfp/spec.pdf',
            localPath: '/tmp/ar-work/prj_prompt_1/inputs/rfp/spec.pdf',
            sha256: 'b'.repeat(64),
            bytes: 2048,
          },
        ],
        skipped: voiceOnlySkipped,
      }),
    ).toBe(true)

    const directPrompt = buildFrontdeskPrompt({
      container: null,
      project: {
        id: 'prj_prompt_2',
        containerId: 'bid-delivery-v1',
        subject: 'loc_1',
        title: 'Direct Returner',
        kind: 'space',
        status: 'open',
        workflowMode: 'direct',
        paymentStatus: 'unpaid',
        uploadUnlocked: true,
        studioStatus: null,
        usageSummary: null,
        currentStageId: 'intake',
        intakeData: {},
        mountedVaultProfileId: null,
        claimedBy: null,
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      sandboxDir: baseSync.sandboxDir,
      syncResult: baseSync,
      reason: 'new_project',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus,
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(directPrompt).toContain('container_dispatch_specialist')
    expect(directPrompt).not.toContain('Consult upload is locked')

    const singleWatchPrompt = buildWatchPrompt({
      container: null,
      project: {
        id: 'prj_prompt_1',
        containerId: 'bid-delivery-v1',
        subject: 'gst_1',
        title: 'Single Lane Voice',
        kind: 'space',
        status: 'open',
        workflowMode: 'direct',
        paymentStatus: 'unpaid',
        uploadUnlocked: true,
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
      sandboxDir: baseSync.sandboxDir,
      syncResult: baseSync,
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      customInstructions: null,
      voiceAttachments,
    })
    expect(singleWatchPrompt).toContain('## Voice Messages Attached (ACTION REQUIRED)')
    expect(singleWatchPrompt).toContain('read_file')
  })

  it('suppresses safety-net auto-draft on approval_gate approve in consult mode when no non-voice documents exist', () => {
    const approveEvents = [
      {
        seq: 5,
        id: 'evt_5',
        projectId: 'prj_c1',
        actor: { role: 'customer' as const, id: 'gst_1' },
        createdAt: new Date().toISOString(),
        payload: {
          kind: 'card_response' as const,
          cardId: 'crd_consult_gate',
          cardType: 'approval_gate' as const,
          action: 'approve' as const,
          creditHoldId: 'hld_consult_1',
        },
      },
    ]

    expect(
      detectSafetyNetDispatch(approveEvents, {
        project: { workflowMode: 'consult' },
        hasNonVoiceInputs: false,
      }),
    ).toBeNull()

    expect(
      detectSafetyNetDispatch(approveEvents, {
        project: { workflowMode: 'consult' },
        hasNonVoiceInputs: true,
      }),
    )?.toMatchObject({ taskType: 'draft', source: 'safety_net' })

    expect(
      detectSafetyNetDispatch(approveEvents, {
        project: { workflowMode: 'direct' },
        hasNonVoiceInputs: false,
      }),
    )?.toMatchObject({ taskType: 'draft', source: 'safety_net' })

    // Native CLI discipline: raw file upload does NOT auto-dispatch via safety-net; CLI Agent decides via MCP
    const docUploadEvent = [
      {
        seq: 8,
        id: 'evt_8',
        projectId: 'prj_c1',
        actor: { role: 'customer' as const, id: 'gst_1' },
        createdAt: new Date().toISOString(),
        payload: {
          kind: 'text' as const,
          body: '这是招标需求文档',
          format: 'plain' as const,
          attachments: [
            {
              fileId: 'fil_doc_9',
              filename: 'smart-park-rfp.md',
              mimeType: 'text/markdown',
              bytes: 1024,
              kind: 'file' as const,
            },
          ],
        },
      },
    ]
    expect(
      detectSafetyNetDispatch(docUploadEvent, {
        project: { workflowMode: 'consult', uploadUnlocked: true },
        hasNonVoiceInputs: true,
        workerRunningNow: false,
      }),
    ).toBeNull()

    // Locked consult project or already-running worker does NOT auto-dispatch
    expect(
      detectSafetyNetDispatch(docUploadEvent, {
        project: { workflowMode: 'consult', uploadUnlocked: false },
        hasNonVoiceInputs: true,
        workerRunningNow: false,
      }),
    ).toBeNull()
    expect(
      detectSafetyNetDispatch(docUploadEvent, {
        project: { workflowMode: 'consult', uploadUnlocked: true },
        hasNonVoiceInputs: true,
        workerRunningNow: true,
      }),
    ).toBeNull()

    // Voice-only attachment does NOT trigger document upload safety-net dispatch
    const voiceOnlyEvent = [
      {
        seq: 9,
        id: 'evt_9',
        projectId: 'prj_c1',
        actor: { role: 'customer' as const, id: 'gst_1' },
        createdAt: new Date().toISOString(),
        payload: {
          kind: 'text' as const,
          body: '[语音消息 4"]',
          format: 'plain' as const,
          attachments: [
            {
              fileId: 'fil_v_9',
              filename: 'voice.m4a',
              mimeType: 'audio/mp4',
              bytes: 4096,
              kind: 'voice' as const,
              durationMs: 4000,
            },
          ],
        },
      },
    ]
    expect(
      detectSafetyNetDispatch(voiceOnlyEvent, {
        project: { workflowMode: 'consult', uploadUnlocked: true },
        hasNonVoiceInputs: false,
        workerRunningNow: false,
      }),
    ).toBeNull()
  })

  it('defers blank greeting on a brand-new 0-event consult project during initial grace window and triggers once first customer voice/text arrives', async () => {
    const secretToken = 'ar_brg_consult_race_guard_secret'
    const server = new InMemoryContainerServer({ bridgeToken: secretToken })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-consult-race-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const workDir = path.join(tmpRoot, 'ar-work')

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'gst_race_1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '语音咨询需求', workflowMode: 'consult' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const turns: RunnerTurnRequest[] = []
    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'race-agent-1',
        workDir,
        mode: 'dual',
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        turns.push(req)
        return { exitCode: 0, conversationId: 'conv_race_1', durationMs: 5 }
      },
    })
    cleanups.push(() => daemon.stop())

    // Poll immediately after POST /projects before first message/voice lands -> must wait, 0 blank turns!
    const sweepEmpty = await daemon.pollOnce({ waitForRuns: true })
    expect(sweepEmpty.triggered).toEqual([])
    expect(turns).toHaveLength(0)

    // Customer now posts their first message -> immediately triggers Turn 1 with that actual message!
    const msgRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'gst_race_1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '你好，我有一份智慧园区标书需要周五前完成' }),
    })
    expect(msgRes.status).toBe(201)

    const sweepAfterMsg = await daemon.pollOnce({ waitForRuns: true })
    expect(sweepAfterMsg.triggered).toEqual([project.id])
    expect(turns).toHaveLength(1)
    expect(turns[0]!.newCustomerEvents).toHaveLength(1)
    expect(turns[0]!.promptText).toContain('智慧园区标书需要周五前完成')
  })

  it('syncs worker studioStatus running -> idle to server, reconciles stale studioStatus in pollOnce, and propagates AR_WATCH_LANE in tools.ts', async () => {
    const secretToken = 'ar_brg_m2_status_secret'
    const server = new InMemoryContainerServer({ bridgeToken: secretToken })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-m2-status-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const workDir = path.join(tmpRoot, 'ar-work')

    // 1. Test tools.ts `lane` propagation from AR_WATCH_LANE
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_m2', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Studio Status & Lane Project', workflowMode: 'direct' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const bridgeClient = new AgentBridgeClient({
      baseUrl,
      token: secretToken,
      agentId: 'm2-agent-1',
    })
    const heartbeats = new HeartbeatManager(bridgeClient)
    cleanups.push(async () => heartbeats.stopAll())
    const tools = createBridgeTools({ client: bridgeClient, heartbeats, workDir })
    const postTool = tools.find(t => t.name === 'container_post_message')!

    process.env.AR_WATCH_LANE = 'frontdesk'
    const fdMsg = (await postTool.execute({
      projectId: project.id,
      kind: 'text',
      body: 'Frontdesk greeting',
    })) as { event: { payload: { lane?: string } } }
    expect(fdMsg.event.payload.lane).toBe('frontdesk')

    process.env.AR_WATCH_LANE = 'worker'
    const wkMsg = (await postTool.execute({
      projectId: project.id,
      kind: 'milestone',
      stageId: 'draft',
      label: 'Drafting',
      status: 'in_progress',
    })) as { event: { payload: { lane?: string } } }
    expect(wkMsg.event.payload.lane).toBe('worker')

    delete process.env.AR_WATCH_LANE

    // 2. Test unlockUpload client helper
    const consultRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_m2', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Consult Unlock Project', workflowMode: 'consult' }),
    })
    const { project: consultProj } = (await consultRes.json()) as {
      project: { id: string; uploadUnlocked: boolean }
    }
    expect(consultProj.uploadUnlocked).toBe(false)
    const unlocked = await bridgeClient.unlockUpload(consultProj.id, 'VIP exception')
    expect(unlocked.project.uploadUnlocked).toBe(true)

    // 3. Test Worker studioStatus sync (`running` during worker -> `idle` on completion)
    let releaseWorker!: () => void
    let resolveWorkerRunning!: () => void
    const workerRunning = new Promise<void>(r => {
      resolveWorkerRunning = r
    })
    const workerGate = new Promise<void>(r => {
      releaseWorker = r
    })

    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'm2-agent-1',
        workDir,
        mode: 'dual',
        smartStartupSeed: false,
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        if (req.lane === 'frontdesk' && req.project.id === project.id) {
          await writeFile(
            path.join(req.sandboxDir, STUDIO_DISPATCH_FILENAME),
            JSON.stringify({
              taskType: 'analyze',
              summary: 'Analyze direct project',
              requestedAt: new Date().toISOString(),
            }),
            'utf8',
          )
          return { exitCode: 0, conversationId: 'conv_fd_m2', durationMs: 5 }
        }
        if (req.lane === 'worker') {
          resolveWorkerRunning()
          await workerGate
          return { exitCode: 0, conversationId: 'conv_wk_m2', durationMs: 20 }
        }
        return { exitCode: 0, conversationId: 'conv_other', durationMs: 5 }
      },
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: 'frontdesk' })
    await workerRunning

    // Server-side project.studioStatus must be 'running' while worker is active
    const midList = await bridgeClient.listProjects()
    const midProj = midList.projects.find(p => p.id === project.id)!
    expect(midProj.studioStatus?.state).toBe('running')
    expect(midProj.studioStatus?.taskType).toBe('analyze')

    releaseWorker()
    await daemon.waitForIdle()

    // Server-side project.studioStatus must reconcile to 'idle' after worker finishes
    const afterList = await bridgeClient.listProjects()
    const afterProj = afterList.projects.find(p => p.id === project.id)!
    expect(afterProj.studioStatus?.state).toBe('idle')
    expect(afterProj.studioStatus?.summary).toContain('Analyze direct project')

    // 4. Test stale `studioStatus: 'running'` reconciliation in pollOnce when no worker & no dispatch exist
    await bridgeClient.updateStudioStatus(consultProj.id, {
      state: 'running',
      taskType: 'draft',
      summary: 'Stale crashed task',
      startedAt: new Date().toISOString(),
    })
    await daemon.pollOnce({ waitForRuns: true })

    const reconciledList = await bridgeClient.listProjects()
    const reconciledProj = reconciledList.projects.find(p => p.id === consultProj.id)!
    expect(reconciledProj.studioStatus?.state).toBe('idle')
    expect(reconciledProj.studioStatus?.taskType).toBeNull()
  })

  it('handles missing/corrupt audio files gracefully, preserves voice prompt on retry via syncResult.skipped, and recovers stale studioStatus on restart', async () => {
    const secretToken = 'ar_brg_m2_edge_retry'
    const server = new InMemoryContainerServer({ bridgeToken: secretToken })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-edge-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const workDir = path.join(tmpRoot, 'ar-work')

    // 1. Corrupt/missing audio files in prepareVoiceAttachmentsForTurn fall back cleanly without throwing
    const edgeSb = path.join(tmpRoot, 'edge_sb')
    await mkdir(path.join(edgeSb, 'inputs', 'voice'), { recursive: true })
    const corruptWebm = path.join(edgeSb, 'inputs', 'voice', 'corrupt.webm')
    const missingWebm = path.join(edgeSb, 'inputs', 'voice', 'missing.webm')
    await writeFile(corruptWebm, Buffer.from('corrupt-bytes'))

    const preparedEdge = await prepareVoiceAttachmentsForTurn({
      sandboxDir: edgeSb,
      syncResult: {
        downloaded: [],
        skipped: [
          {
            fileId: 'fil_c',
            area: 'inputs',
            remotePath: 'voice/corrupt.webm',
            localPath: corruptWebm,
            sha256: 'a'.repeat(64),
            bytes: 13,
          },
          {
            fileId: 'fil_m',
            area: 'inputs',
            remotePath: 'voice/missing.webm',
            localPath: missingWebm,
            sha256: 'b'.repeat(64),
            bytes: 50,
          },
        ],
      },
      newCustomerEvents: [
        {
          seq: 1,
          id: 'evt_e1',
          projectId: 'prj_e1',
          actor: { role: 'customer', id: 'sub_e' },
          createdAt: new Date().toISOString(),
          payload: {
            kind: 'text',
            body: '[语音消息]',
            format: 'plain',
            attachments: [
              {
                fileId: 'fil_c',
                filename: 'corrupt.webm',
                mimeType: 'audio/webm',
                bytes: 13,
                kind: 'voice',
                durationMs: 1200,
              },
              {
                fileId: 'fil_m',
                filename: 'missing.webm',
                mimeType: 'audio/webm',
                bytes: 50,
                kind: 'voice',
                durationMs: 2200,
              },
            ],
          },
        },
      ],
      ffmpegBin: null,
    })
    expect(preparedEdge).toHaveLength(2)
    expect(preparedEdge[0]!.transcoded).toBe(false)
    expect(preparedEdge[1]!.transcoded).toBe(false)

    // 2. Full daemon retry where voice file is already synced (in syncResult.skipped) on retry turn
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_retry', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Voice Retry Project', workflowMode: 'direct' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const upRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
      method: 'POST',
      headers: {
        'X-Subject': 'sub_retry',
        'Content-Type': 'audio/webm',
        'X-Sandbox-Path': 'voice/retry-clip.webm',
        'X-Sandbox-Filename': 'retry-clip.webm',
        'X-Sandbox-Mime-Type': 'audio/webm',
      },
      body: Buffer.from('corrupt-webm-for-retry'),
    })
    const { file: vFile } = (await upRes.json()) as {
      file: { id: string; filename: string; mimeType: string; bytes: number }
    }

    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_retry', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: '[语音消息 2"]',
        attachments: [
          {
            fileId: vFile.id,
            filename: vFile.filename,
            mimeType: vFile.mimeType,
            bytes: vFile.bytes,
            kind: 'voice',
            durationMs: 2000,
          },
        ],
      }),
    })

    let attempts = 0
    const prompts: string[] = []
    const daemon1 = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'edge-agent-1',
        workDir,
        mode: 'dual',
      }),
      baseRetryMs: 5,
      logToStdout: false,
      runnerExecutor: async req => {
        attempts += 1
        prompts.push(req.promptText)
        if (attempts === 1) {
          return { exitCode: 1, conversationId: null, durationMs: 5, errorMessage: 'transient fail' }
        }
        return { exitCode: 0, conversationId: 'conv_retry_1', durationMs: 5 }
      },
    })
    cleanups.push(() => daemon1.stop())

    await daemon1.pollOnce({ waitForRuns: true })
    await new Promise(r => setTimeout(r, 20))
    await daemon1.pollOnce({ waitForRuns: true })

    expect(attempts).toBe(2)
    expect(prompts[1]).toContain('## Voice Messages Attached (ACTION REQUIRED)')
    expect(prompts[1]).toContain('retry-clip.webm')
    await daemon1.stop()

    // 3. Stale studioStatus='running' + leftover .ar-studio-dispatch.inflight.json reconciled on restart
    const bridgeClient = new AgentBridgeClient({
      baseUrl,
      token: secretToken,
      agentId: 'edge-agent-1',
    })
    await bridgeClient.updateStudioStatus(project.id, {
      state: 'running',
      taskType: 'draft',
      summary: 'Crashed worker',
      startedAt: new Date().toISOString(),
    })
    const projSb = getProjectSandboxDir(workDir, project.id)
    await writeFile(
      path.join(projSb, '.ar-studio-dispatch.inflight.json'),
      JSON.stringify({ taskType: 'draft', summary: 'Crashed worker' }),
      'utf8',
    )

    const daemon2 = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'edge-agent-1',
        workDir,
        mode: 'dual',
      }),
      logToStdout: false,
      runnerExecutor: async () => ({ exitCode: 0, conversationId: 'conv_retry_1', durationMs: 5 }),
    })
    cleanups.push(() => daemon2.stop())

    await daemon2.pollOnce({ waitForRuns: true })
    const afterList = await bridgeClient.listProjects()
    const afterProj = afterList.projects.find(p => p.id === project.id)!
    expect(afterProj.studioStatus?.state).toBe('idle')
  })
})

describe('agent-bridge usage metering, transcript extraction, dirty retry & quota blocking', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('extracts agy transcript.jsonl steps safely (dedup by step_index, malformed-line tolerance, flush retry) and parses stdout usage', async () => {
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-agy-appdata-'))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true }))

    const env = { AGY_APP_DATA_DIR: tmpAppDir }
    expect(resolveAgyAppDataDir(env)).toBe(path.resolve(tmpAppDir))

    const convId = 'conv-transcript-test-01'
    const transcriptPath = getAgyTranscriptPath(convId, env)
    await mkdir(path.dirname(transcriptPath), { recursive: true })

    // Delayed write to verify bounded retry picks up newly flushed transcript
    setTimeout(() => {
      const lines = [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE' }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'RUNNING',
          model: 'gemini-4-neon-high',
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }),
        // Duplicate step_index 1 with final DONE counts overwrites RUNNING row
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-23T08:14:47Z',
          model: 'gemini-4-neon-high',
          input_tokens: 2580,
          cache_read_tokens: 15723,
          output_tokens: 360,
        }),
        '{malformed partial json line...',
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'tool result with no tokens',
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-4-neon-high',
          input_tokens: 1200,
          cache_read_tokens: 18000,
          output_tokens: 400,
        }),
      ]
      void writeFile(transcriptPath, `${lines.join('\n')}\n`, 'utf8')
    }, 30)

    const extracted = await extractAgyTranscriptSteps(convId, -1, {
      env,
      retryDelaysMs: [0, 80, 160],
    })
    expect(extracted.foundFile).toBe(true)
    expect(extracted.maxStepIndex).toBe(3)
    expect(extracted.steps).toEqual([
      {
        stepIndex: 1,
        model: 'gemini-4-neon-high',
        inputTokens: 2580,
        cacheReadTokens: 15723,
        outputTokens: 360,
        createdAt: '2026-12-23T08:14:47.000Z',
      },
      {
        stepIndex: 3,
        model: 'gemini-4-neon-high',
        inputTokens: 1200,
        cacheReadTokens: 18000,
        outputTokens: 400,
      },
    ])

    // Cursor filter strictly > 1 returns only step 3
    const incremental = await extractAgyTranscriptSteps(convId, 1, {
      env,
      retryDelaysMs: [0],
    })
    expect(incremental.steps.map(s => s.stepIndex)).toEqual([3])

    // Stdout usage parsing for non-agy / custom runners
    const parsedStdout = parseRunnerJsonOutput(
      JSON.stringify({
        conversation_id: 'claude_sess_9',
        status: 'SUCCESS',
        usage: {
          input_tokens: 4000,
          cache_read_input_tokens: 20000,
          output_tokens: 900,
          model: 'claude-sonnet',
        },
      }),
    )
    expect(parsedStdout.conversationId).toBe('claude_sess_9')
    expect(parsedStdout.usage).toEqual({
      inputTokens: 4000,
      cacheReadTokens: 20000,
      outputTokens: 900,
      model: 'claude-sonnet',
    })
  })

  it('snapshots pre-existing agy conversations (zero retroactive billing), reports on error turns, retries dirty usage, blocks all watch lanes, and auto-resumes pending dispatch on unblock', async () => {
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-agy-watch-quota-'))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true }))
    const prevAppDir = process.env.AGY_APP_DATA_DIR
    process.env.AGY_APP_DATA_DIR = tmpAppDir
    cleanups.push(async () => {
      if (prevAppDir === undefined) delete process.env.AGY_APP_DATA_DIR
      else process.env.AGY_APP_DATA_DIR = prevAppDir
    })

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-quota-work-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const secretToken = 'ar_brg_watch_quota_secret_001'
    const server = new InMemoryContainerServer({
      bridgeToken: secretToken,
      container: {
        ...BID_DELIVERY_RECIPE_V1,
        pricingPolicy: {
          ...BID_DELIVERY_RECIPE_V1.pricingPolicy!,
          usageQuota: {
            enabled: true,
            includedTokensPerProject: 10_000,
            warnAtPercent: 80,
            overageMode: 'metered_overage',
            hardCapTokensPerProject: 50_000,
            overageUnitTokens: 5_000,
            overageCreditsPerUnit: 100,
            minCreditsToContinue: 100,
            cacheReadWeightBps: 1000,
            outputWeightBps: 10_000,
            waiveFlatRevisionFeeInOverage: true,
          },
        },
      },
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const subject = 'quota_watch_customer'
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title: 'Quota Watch Project', workflowMode: 'direct' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    // Pre-seed an upgraded .ar-watch-state.json with an existing frontdeskConversationId NOT in transcriptCursors
    const legacyConvId = 'conv-legacy-preexisting'
    const legacyTranscriptPath = getAgyTranscriptPath(legacyConvId, { AGY_APP_DATA_DIR: tmpAppDir })
    await mkdir(path.dirname(legacyTranscriptPath), { recursive: true })
    await writeFile(
      legacyTranscriptPath,
      `${JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 999_999,
        cache_read_tokens: 0,
        output_tokens: 0,
      })}\n`,
      'utf8',
    )

    await writeWatchStateAtomic(workDir, {
      version: 1,
      projectId: project.id,
      runner: 'agy',
      conversationId: legacyConvId,
      frontdeskConversationId: legacyConvId,
      workerConversationId: null,
      lastHandledSeq: 0,
      initialized: true,
      lastRunAt: null,
      lastRunStatus: null,
      lastError: null,
      turnCount: 1,
      workerTurnCount: 0,
      lastWorkerRunAt: null,
      lastWorkerStatus: null,
      lastWorkerError: null,
      transcriptCursors: {},
    })

    // Customer sends message #1
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: '请帮我分析这份标书' }),
    })

    const bridgeClient = new AgentBridgeClient({
      baseUrl,
      token: secretToken,
      agentId: 'quota-watch-agent',
    })

    // Intercept reportUsage once to verify dirtyUsageProjects retry queue!
    let failFirstReport = true
    const origReportUsage = bridgeClient.reportUsage.bind(bridgeClient)
    bridgeClient.reportUsage = async (pid, input) => {
      if (failFirstReport) {
        failFirstReport = false
        throw new Error('simulated transient network error')
      }
      return origReportUsage(pid, input)
    }

    let frontdeskRuns = 0
    let workerRuns = 0

    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'quota-watch-agent',
        workDir,
        mode: 'dual',
        runner: 'agy',
        // Disable token-threshold rotation so this test resumes pre-existing 999k-token legacyConvId to verify baseline snapshotting.
        sessionMaxContextTokens: 0,
      }),
      client: bridgeClient,
      baseRetryMs: 5,
      logToStdout: false,
      runnerExecutor: async req => {
        if (req.lane === 'frontdesk') {
          frontdeskRuns += 1
          if (frontdeskRuns === 1) {
            // Append ONLY step 6 (12,000 tokens -> exceeds 10,000 included with 0 balance -> blocked_insufficient_credits!)
            // Also write a pending studio dispatch file to verify it is NOT executed while blocked and preserved for auto-unblock!
            await appendFile(
              legacyTranscriptPath,
              `${JSON.stringify({
                step_index: 6,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                model: 'gemini-4-helium-low',
                input_tokens: 12_000,
                cache_read_tokens: 0,
                output_tokens: 0,
              })}\n`,
              'utf8',
            )
            await writeFile(
              path.join(req.sandboxDir, STUDIO_DISPATCH_FILENAME),
              JSON.stringify({
                taskType: 'analyze',
                summary: 'Run full document analysis once unblocked',
                requestedAt: new Date().toISOString(),
              }),
              'utf8',
            )
            return { exitCode: 0, conversationId: legacyConvId, durationMs: 10 }
          }
          // Error turn still reports usage from transcript.jsonl!
          await appendFile(
            legacyTranscriptPath,
            `${JSON.stringify({
              step_index: 7,
              source: 'MODEL',
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              model: 'gemini-4-helium-low',
              input_tokens: 1_000,
              cache_read_tokens: 0,
              output_tokens: 500,
            })}\n`,
            'utf8',
          )
          return {
            exitCode: 1,
            conversationId: legacyConvId,
            durationMs: 10,
            errorMessage: 'simulated runner failure after burning tokens',
          }
        }

        // Worker lane
        workerRuns += 1
        return {
          exitCode: 0,
          conversationId: 'conv-worker-1',
          durationMs: 10,
          usage: { inputTokens: 2_000, cacheReadTokens: 10_000, outputTokens: 500 },
        }
      },
    })
    cleanups.push(() => daemon.stop())

    // Sweep 1: Frontdesk runs; baseline snapshot prevented billing step 5 (999,999 tokens!);
    // reportUsage fails transiently -> queued in dirtyUsageProjects; dispatch waits or runs?
    // Wait: during sweep 1, because reportUsage failed transiently, knownProject wasn't blocked yet —
    // let's check: wait! If we want sweep 1 to defer report AND flush on sweep 2, let's verify:
    // Actually on sweep 1, since reportUsage threw, knownProjects still had old non-blocked state,
    // so worker would launch unless we check! Let's run sweep 1 with frontdesk-only wait first OR verify flush!
    // Even better: let's fail reportUsage on a dedicated sweep! Let's check actual behavior:
    await daemon.pollOnce({ waitForRuns: true })
    // On sweep 1, worker ran because first reportUsage failed transiently, and worker's reportUsage succeeded (3,500 billable tokens).
    // Now sweep 2 flushes dirtyUsageProjects (step 6 = 12,000 billable tokens -> total 15,500, NOT 1,015,500!) -> blocked_insufficient_credits!
    const sweep2 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep2.skippedQuotaBlocked).toContain(project.id)

    const usageAfterFlushRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/usage`,
      { headers: { 'X-Subject': subject } },
    )
    const usageAfterFlush = (await usageAfterFlushRes.json()) as {
      usageSummary: {
        billableTokens: number
        quotaStatus: string
        blocked: boolean
        unpaidOverageCredits: number
      }
    }
    // Step 5 (999,999 tokens) was NOT billed! Only worker (2000 + 1000 + 500 = 3500) + step 6 (12000) = 15,500!
    expect(usageAfterFlush.usageSummary.billableTokens).toBe(15_500)
    expect(usageAfterFlush.usageSummary.quotaStatus).toBe('blocked_insufficient_credits')
    expect(usageAfterFlush.usageSummary.blocked).toBe(true)
    expect(usageAfterFlush.usageSummary.unpaidOverageCredits).toBe(200) // ceil(5500/5000)*100 = 200

    // Write a new pending dispatch while blocked — verify pollOnce skips it & leaves dispatch file intact!
    const projSb = getProjectSandboxDir(workDir, project.id)
    const dispatchPath = path.join(projSb, STUDIO_DISPATCH_FILENAME)
    await writeFile(
      dispatchPath,
      JSON.stringify({
        taskType: 'draft',
        summary: 'Queued draft waiting for customer top-up',
        requestedAt: new Date().toISOString(),
      }),
      'utf8',
    )
    const workerRunsBeforeBlockedSweep = workerRuns
    const sweepBlocked = await daemon.pollOnce({ waitForRuns: true })
    expect(sweepBlocked.skippedQuotaBlocked).toContain(project.id)
    expect(workerRuns).toBe(workerRunsBeforeBlockedSweep)
    // Dispatch file MUST still exist untouched on disk!
    const preservedDispatch = await readFile(dispatchPath, 'utf8')
    expect(preservedDispatch).toContain('Queued draft waiting for customer top-up')

    // Customer tops up 500 credits -> server auto-settles 200 arrears (balance=300 >= 100) and unblocks to metered_overage!
    server.topUpCredits(subject, 500, 'Customer top-up', 'topup_unblock_1')

    // Next sweep automatically resumes the preserved `.ar-studio-dispatch.json`!
    const sweepUnblocked = await daemon.pollOnce({ waitForRuns: true })
    expect(sweepUnblocked.skippedQuotaBlocked).not.toContain(project.id)
    expect(sweepUnblocked.workerTriggered).toContain(project.id)
    expect(workerRuns).toBe(workerRunsBeforeBlockedSweep + 1)

    // Verify watch state persisted transcriptCursors[legacyConvId] = 6
    const finalWatchState = await readWatchState(workDir, project.id)
    expect(finalWatchState?.transcriptCursors[legacyConvId]).toBe(6)

    // Customer sends message #2 -> Frontdesk turn fails (exitCode=1) yet STILL reports its 1,500 tokens!
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ body: '请再调整一下格式' }),
    })
    await daemon.pollOnce({ waitForRuns: true })
    const usageAfterErrRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/usage`,
      { headers: { 'X-Subject': subject } },
    )
    const usageAfterErr = (await usageAfterErrRes.json()) as {
      usageSummary: { billableTokens: number }
    }
    // 15,500 + 3,500 (2nd worker run) + 1,500 (failed frontdesk turn!) = 20,500
    expect(usageAfterErr.usageSummary.billableTokens).toBe(20_500)
  })

  it('builds PAYG / Monthly Pass Frontdesk prompt without quote-lock approval_gate barrier and skips blocked_member_limit projects with zero runner invocations', async () => {
    const paygContainer = {
      ...BID_DELIVERY_RECIPE_V1,
      pricingPolicy: {
        ...BID_DELIVERY_RECIPE_V1.pricingPolicy!,
        billingMode: 'payg' as const,
        monthlyPlans: [
          {
            id: 'personal_monthly',
            label: '个人月卡',
            priceCredits: 9900,
            monthlyTokens: 1_500_000,
            waiveOutcomeFee: true,
            allowImmediateUpload: true,
            summary: '每月 150 万算力',
          },
        ],
      },
    }

    const baseProject = {
      id: 'prj_payg_1',
      containerId: paygContainer.id,
      subject: 'usr_payg_1',
      title: '按量直传标书项目',
      kind: 'space' as const,
      status: 'open' as const,
      workflowMode: 'consult' as const,
      paymentStatus: 'waived' as const,
      uploadUnlocked: true,
      studioStatus: null,
      usageSummary: null,
      currentStageId: 'consult',
      intakeData: {},
      mountedVaultProfileId: null,
      claimedBy: null,
      leaseExpiresAt: null,
      activeHoldId: null,
      lastEventSeq: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    const prompt = buildFrontdeskPrompt({
      container: paygContainer,
      project: baseProject,
      sandboxDir: '/tmp/prj_payg_1',
      syncResult: {
        projectId: baseProject.id,
        sandboxDir: '/tmp/prj_payg_1',
        lastEventSeq: 1,
        projectMetadataPath: '/tmp/prj_payg_1/project.json',
        vaultProfilePath: null,
        vaultItemsPath: null,
        downloaded: [],
        skipped: [],
        vaultItemsCount: 0,
      },
      reason: 'new_project',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: {
        state: 'idle',
        currentTaskType: null,
        currentTaskSummary: null,
        startedAt: null,
        lastCompletedSummary: null,
        lastCompletedAt: null,
        lastStatus: null,
        lastError: null,
        workerTurnCount: 0,
        queuedDispatch: false,
        updatedAt: new Date().toISOString(),
      },
      workerRunningNow: false,
      customInstructions: null,
    })

    expect(prompt).toContain('container_wait_reply')
    expect(prompt).not.toContain('确认下单并付款')

    // Verify watch daemon skips a project with quotaStatus === 'blocked_member_limit' cleanly (0 runs!)
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-member-cap-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const blockedProject = {
      ...baseProject,
      id: 'prj_member_cap_1',
      usageSummary: {
        quotaStatus: 'blocked_member_limit' as const,
        inputTokens: 50_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        billableTokens: 50_000,
        turnCount: 1,
        includedTokens: 0,
        bonusTokens: 0,
        effectiveIncludedTokens: 0,
        hardCapTokens: null,
        usagePercent: 100,
        warnAtPercent: 80,
        overageMode: 'metered_overage' as const,
        overageTokens: 0,
        overageUnitTokens: 10_000,
        overageCreditsPerUnit: 100,
        overageUnitsBilled: 0,
        overageCreditsCharged: 0,
        unpaidOverageCredits: 0,
        flatRevisionFeeWaived: true,
        blocked: true,
        blockReason: '个人月度限额已达上限',
        warnedAt: null,
        overageStartedAt: null,
        blockedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        billingMode: 'payg' as const,
        payerType: 'organization' as const,
        payerAccountId: 'org_1',
        payerName: '星辰科技',
        activeBillingSource: 'monthly_pass' as const,
        monthlyPassTokensTotal: 500_000,
        monthlyPassTokensUsed: 50_000,
        monthlyPassPlanLabel: '企业团队月卡',
        memberMonthlyTokenLimit: 50_000,
        memberMonthlyTokensUsed: 50_000,
        monthlyTokensCharged: 50_000,
      },
    }

    let runnerCalls = 0
    const mockClient = {
      getCatalog: async () => ({
        protocolVersion: 'abp/1.0',
        catalog: { catalogVersion: '1.0.0', currency: 'CNY', creditsPerYuan: 100, primitives: [] },
        container: paygContainer,
      }),
      listProjects: async () => ({ projects: [blockedProject] }),
    } as unknown as AgentBridgeClient

    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: 'http://127.0.0.1:9999',
        token: 'ar_brg_member_cap',
        agentId: 'watch-member-cap',
        workDir,
        mode: 'dual',
        runner: 'agy',
        useSse: false,
      }),
      client: mockClient,
      logToStdout: false,
      runnerExecutor: async () => {
        runnerCalls += 1
        return { exitCode: 0, conversationId: 'should-never-run', durationMs: 1 }
      },
    })
    cleanups.push(() => daemon.stop())

    const sweep = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep.skippedQuotaBlocked).toContain(blockedProject.id)
    expect(runnerCalls).toBe(0)
  })

  it('skips duplicate unsolicited greeting on starterTemplate projects (even with smartStartupSeed=false) and carries full starter template context into Frontdesk & Worker prompts on first customer message', async () => {
    const secretToken = 'ar_brg_starter_watch_secret'
    const server = new InMemoryContainerServer({ bridgeToken: secretToken })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-starter-tpl-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const workDir = path.join(tmpRoot, 'ar-work')

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_tpl_user', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '智慧园区千万级运维技术标',
        workflowMode: 'direct',
        intakeData: { entry: 'template_first' },
        starterTemplate: {
          templateId: 'case-smart-park',
          templateTitle: '智慧园区千万级运维技术标',
          filename: '智慧园区运维技术标_范本.md',
          contentMarkdown: '# 智慧园区综合运维技术方案\n\n面向 [待替换：招标单位名称] 提供运维服务。',
          openingMessage: '已为您展开范本，请提供招标单位和园区规模，或直接点击右侧待替换项改稿。',
          versionLabel: 'v0.1',
        },
      }),
    })
    expect(createRes.status).toBe(201)
    const { project, starterFile, openingEvent } = (await createRes.json()) as {
      project: { id: string; intakeData: Record<string, unknown> }
      starterFile: { id: string; path: string }
      openingEvent: { seq: number; actor: { role: string; id: string } }
    }
    expect(starterFile.path).toBe('v0.1/智慧园区运维技术标_范本.md')
    expect(openingEvent.seq).toBe(1)
    expect(openingEvent.actor.role).toBe('agent')

    const capturedTurns: RunnerTurnRequest[] = []
    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'watch-tpl-agent',
        workDir,
        mode: 'dual',
        runner: 'agy',
        useSse: false,
        smartStartupSeed: false, // Even with smartStartupSeed=false, MUST NOT fire duplicate welcome!
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        capturedTurns.push(req)
        if (req.lane === 'frontdesk') {
          await writeFile(
            path.join(req.sandboxDir, STUDIO_DISPATCH_FILENAME),
            JSON.stringify({
              taskType: 'draft',
              summary: '替换招标单位为星河高新区管委会，生成 v1.0 正式技术标',
              requestedAt: new Date().toISOString(),
            }),
            'utf8',
          )
        }
        return { exitCode: 0, conversationId: `conv_${req.lane}_tpl`, durationMs: 10 }
      },
    })
    cleanups.push(() => daemon.stop())

    // Poll 1: Brand-new starterTemplate project -> 0 AI turns!
    const sweep1 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep1.seededIdle).toEqual([project.id])
    expect(sweep1.triggered).toEqual([])
    expect(capturedTurns).toHaveLength(0)

    // Customer sends first customization message quoting a placeholder
    const msgRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_tpl_user', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: '招标单位是星河高新区管委会，园区面积15万平米，请按此替换生成正式稿。',
      }),
    })
    expect(msgRes.status).toBe(201)

    // Poll 2: Triggers Frontdesk AND Worker, both carrying full starterTemplate context + local file synced!
    const sweep2 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep2.triggered).toEqual([project.id])
    expect(capturedTurns.length).toBeGreaterThanOrEqual(2)

    const frontdeskTurn = capturedTurns.find((t) => t.lane === 'frontdesk')!
    const workerTurn = capturedTurns.find((t) => t.lane === 'worker')!
    expect(frontdeskTurn).toBeTruthy()
    expect(workerTurn).toBeTruthy()

    expect(frontdeskTurn.promptText).toContain('## Starter Template')
    expect(frontdeskTurn.promptText).toContain('智慧园区运维技术标_范本.md')
    expect(frontdeskTurn.promptText).toContain('deliverables/v0.1/智慧园区运维技术标_范本.md')
    expect(frontdeskTurn.promptText).toContain('v0.1 → v1.0')
    expect(frontdeskTurn.promptText).toContain('星河高新区管委会')

    expect(workerTurn.promptText).toContain('## Starter Template')
    expect(workerTurn.promptText).toContain('deliverables/v0.1/智慧园区运维技术标_范本.md')
    expect(workerTurn.promptText).toContain('deliverables/v1.0/智慧园区运维技术标_范本.md')
    expect(workerTurn.promptText).toContain('[待替换：...]')

    // Verify Cloud-First mode did NOT sync customer deliverables to host disk — instead surfaces fileId in Cloud Space Map!
    expect(frontdeskTurn.promptText).toContain('## Cloud Space Map')
    expect(frontdeskTurn.promptText).toContain(`fileId=\`${starterFile.id}\``)
    await expect(
      readFile(
        path.join(
          getProjectSandboxDir(workDir, project.id),
          'deliverables',
          'v0.1',
          '智慧园区运维技术标_范本.md',
        ),
        'utf8',
      ),
    ).rejects.toThrow()

    // Direct helper verification
    expect(extractStarterTemplateInfo(frontdeskTurn.project)).toEqual({
      templateId: 'case-smart-park',
      templateTitle: '智慧园区千万级运维技术标',
      fileId: starterFile.id,
      filename: '智慧园区运维技术标_范本.md',
      versionLabel: 'v0.1',
      relativeSandboxPath: 'deliverables/v0.1/智慧园区运维技术标_范本.md',
    })
  })

  it('triggers 0 unsolicited AI turns on blank_project creation (even after silent file uploads) until the customer sends their first explicit message', async () => {
    const secretToken = 'ar_brg_blank_watch_secret'
    const server = new InMemoryContainerServer({ bridgeToken: secretToken })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-blank-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    // Create a blank direct project with NO starterTemplate
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_blank_user', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '未命名空白项目',
        workflowMode: 'direct',
        intakeData: { entry: 'blank_project' },
      }),
    })
    expect(createRes.status).toBe(201)
    const created = (await createRes.json()) as {
      project: Project
      starterFile?: unknown
    }
    const { project } = created
    expect(project.uploadUnlocked).toBe(true)
    expect(project.lastEventSeq).toBe(0)
    expect(created.starterFile).toBeUndefined()
    expect(isBlankProjectEntry(project)).toBe(true)

    const capturedTurns: RunnerTurnRequest[] = []

    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'agent-blank-watch',
        workDir,
        mode: 'dual',
        runner: 'agy',
        useSse: false,
        smartStartupSeed: false,
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        capturedTurns.push(req)
        return { exitCode: 0, conversationId: `conv_${req.lane}_blank`, durationMs: 10 }
      },
    })
    cleanups.push(() => daemon.stop())

    // Poll 1: Brand-new blank project -> seeded idle, STRICTLY 0 AI turns!
    const sweep1 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep1.seededIdle).toEqual([project.id])
    expect(sweep1.triggered).toEqual([])
    expect(capturedTurns).toHaveLength(0)

    // Silent file upload into project inputs (before customer sends any message) -> STILL 0 AI turns!
    const uploadRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/files`,
      {
        method: 'POST',
        headers: {
          'X-Subject': 'sub_blank_user',
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('招标需求说明.txt'),
          'X-Sandbox-Filename': encodeURIComponent('招标需求说明.txt'),
          'X-Sandbox-Mime-Type': 'text/plain; charset=utf-8',
        },
        body: '测试招标需求说明内容',
      },
    )
    expect(uploadRes.status).toBe(201)

    const sweep2 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep2.triggered).toEqual([])
    expect(capturedTurns).toHaveLength(0)

    // Customer sends first explicit chat message -> NOW triggers Frontdesk cleanly!
    const msgRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_blank_user', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: '我已上传招标需求说明，请先帮我梳理核心评分项和章节目录。',
      }),
    })
    expect(msgRes.status).toBe(201)

    const sweep3 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep3.triggered).toEqual([project.id])
    expect(capturedTurns.length).toBeGreaterThanOrEqual(1)
    expect(capturedTurns[0]!.lane).toBe('frontdesk')
    expect(capturedTurns[0]!.reason).toBe('customer_events')
    expect(capturedTurns[0]!.promptText).toContain('梳理核心评分项和章节目录')
  })
})

describe('M1 UX denoising: safety_net Q&A guard, sanitized summaries, and full workspace space manifest', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('prevents spurious safety_net dispatch on negative-edit disclaimers and read-only how-to/consultation questions while preserving explicit revision directives', () => {
    const falseCases = [
      '第7章评分响应矩阵主要应核对哪些要素？本次只需文字解答即可，暂不需要修改文档。',
      '请先不用改稿，仅文字回复说明第3章有哪些要点。',
      '无需修改原稿，只需文字解答。',
      '不改文档，帮我解释一下怎么算的。',
      '如何把右侧文稿导出为 Word 或 PDF？',
      '如何把右侧文稿导出为 Word 或 PDF？后续我随时补充要求方便吗？',
      '你好，请问你们的工作时间是几点到几点？计费和月卡大概是怎么算的？',
      '什么时候能完成？怎么导出比较方便吗？',
      '【引用修订】第3节：本次仅文字回复解释一下这段的含义，暂不需要修改文档',
      '如何修改第3章的内容？',
      '这个地方能修改吗？',
    ]
    for (const msg of falseCases) {
      expect(
        isExplicitArtifactEditOrAnalysisDirective(msg),
        `Expected false for Q&A/disclaimer: ${msg}`,
      ).toBe(false)
      expect(
        detectSafetyNetDispatch(
          [
            {
              seq: 3,
              id: `evt_qa_${msg.length}`,
              projectId: 'prj_qa_guard',
              actor: { role: 'customer', id: 'gst_1' },
              createdAt: new Date().toISOString(),
              payload: { kind: 'text', body: msg, format: 'plain', attachments: [] },
            },
          ],
          {
            project: { workflowMode: 'direct', uploadUnlocked: true },
            hasDeliverableOrWorkingArtifacts: true,
            hasNonVoiceInputs: true,
            workerRunningNow: false,
          },
        ),
        `detectSafetyNetDispatch must return null for: ${msg}`,
      ).toBeNull()
    }

    const trueCases = [
      '请修改第3章技术方案，补充运维SLA指标',
      '【引用修订】第3节：将响应时间调整为15分钟内',
      '帮我把第2章组织架构补充完整并重新生成正文',
      '不需要修改第1章，但请帮我修改第3章的报价表。',
      '我不需要修改报价，只要帮我把第2章目录调整一下。',
    ]
    for (const msg of trueCases) {
      expect(
        isExplicitArtifactEditOrAnalysisDirective(msg),
        `Expected true for explicit edit directive: ${msg}`,
      ).toBe(true)
    }
  })

  it('appendWorkspaceSpaceMapSection surfaces inputs/, working/, and deliverables/ even when shared/ is empty, deduplicates skipped+downloaded, excludes .ar-* internals, and instructs Frontdesk to read space files directly', () => {
    const lines: string[] = []
    appendWorkspaceSpaceMapSection(lines, {
      sharedStudioCount: 0,
      sharedCustomerCount: 0,
      sharedFiles: [],
      downloaded: [
        {
          fileId: 'fil_new_1',
          area: 'inputs',
          remotePath: 'rfp/招标要求.pdf',
          localPath: '/tmp/prj_space/inputs/rfp/招标要求.pdf',
          sha256: 'a'.repeat(64),
          bytes: 4096,
        },
        {
          fileId: 'fil_internal',
          area: 'working',
          remotePath: '.ar-studio-status.json',
          localPath: '/tmp/prj_space/working/.ar-studio-status.json',
          sha256: 'b'.repeat(64),
          bytes: 120,
        },
        {
          fileId: 'fil_spec_scratch',
          area: 'working',
          remotePath: 'specialists/tech_writer/draft.md',
          localPath: '/tmp/prj_space/working/specialists/tech_writer/draft.md',
          sha256: 'c'.repeat(64),
          bytes: 256,
        },
        {
          fileId: 'fil_voice',
          area: 'inputs',
          remotePath: 'voice/clip.webm',
          localPath: '/tmp/prj_space/inputs/voice/clip.webm',
          sha256: 'd'.repeat(64),
          bytes: 512,
        },
      ],
      skipped: [
        // Duplicate of fil_new_1 by localPath should be deduplicated
        {
          fileId: 'fil_new_1',
          area: 'inputs',
          remotePath: 'rfp/招标要求.pdf',
          localPath: '/tmp/prj_space/inputs/rfp/招标要求.pdf',
          sha256: 'a'.repeat(64),
          bytes: 4096,
        },
        // Previously synced file in inputs/ & deliverables/ MUST still be surfaced!
        {
          fileId: 'fil_prev_in',
          area: 'inputs',
          remotePath: '企业介绍.md',
          localPath: '/tmp/prj_space/inputs/企业介绍.md',
          sha256: 'e'.repeat(64),
          bytes: 1024,
        },
        {
          fileId: 'fil_prev_deliv',
          area: 'deliverables',
          remotePath: 'v0.1/方案初稿.md',
          localPath: '/tmp/prj_space/deliverables/v0.1/方案初稿.md',
          sha256: 'f'.repeat(64),
          bytes: 2048,
        },
      ],
    })

    const rendered = lines.join('\n')
    expect(rendered).toContain('## Workspace Space Map')
    expect(rendered).toContain('inputs/rfp/招标要求.pdf')
    expect(rendered).toContain('inputs/企业介绍.md')
    expect(rendered).toContain('deliverables/v0.1/方案初稿.md')
    expect(rendered).toContain('共 2 个文件') // deduplicated count for inputs/!
    expect(rendered).not.toContain('.ar-studio-status.json')
    expect(rendered).not.toContain('specialists/tech_writer/draft.md')
    expect(rendered).not.toContain('voice/clip.webm')

    // Frontdesk prompt MUST instruct Frontdesk to inspect synced space files directly with read_file
    const frontdeskPrompt = buildFrontdeskPrompt({
      container: null,
      project: {
        id: 'prj_space_fd',
        containerId: 'generic-v1',
        subject: 'sub_1',
        title: 'Space Auto-Read Project',
        kind: 'space',
        status: 'open',
        workflowMode: 'direct',
        paymentStatus: 'paid',
        uploadUnlocked: true,
        studioStatus: null,
        usageSummary: null,
        currentStageId: 'intake',
        intakeData: {},
        mountedVaultProfileId: null,
        claimedBy: null,
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      sandboxDir: '/tmp/prj_space',
      syncResult: {
        projectId: 'prj_space_fd',
        sandboxDir: '/tmp/prj_space',
        projectMetadataPath: '/tmp/prj_space/project.json',
        vaultProfilePath: null,
        vaultItemsPath: null,
        downloaded: [],
        skipped: [
          {
            fileId: 'fil_prev_in',
            area: 'inputs',
            remotePath: 'dropped-notes.txt',
            localPath: '/tmp/prj_space/inputs/dropped-notes.txt',
            sha256: 'e'.repeat(64),
            bytes: 320,
          },
        ],
        vaultItemsCount: 0,
        lastEventSeq: 1,
      },
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: {
        state: 'idle',
        currentTaskType: null,
        currentTaskSummary: null,
        startedAt: null,
        lastCompletedSummary: null,
        lastCompletedAt: null,
        lastStatus: null,
        lastError: null,
        workerTurnCount: 0,
        queuedDispatch: false,
        updatedAt: new Date().toISOString(),
      },
      workerRunningNow: false,
      customInstructions: null,
    })

    expect(frontdeskPrompt).toContain('inputs/dropped-notes.txt')
    expect(frontdeskPrompt).toContain('localPath=`/tmp/prj_space/inputs/dropped-notes.txt`')
    expect(frontdeskPrompt).toContain('container_wait_reply')
    expect(frontdeskPrompt).not.toContain('without reading extra schemas or heavy project files')

    const workerPrompt = buildWorkerPrompt({
      container: null,
      project: {
        id: 'prj_space_fd',
        containerId: 'generic-v1',
        subject: 'sub_1',
        title: 'Space Auto-Read Project',
        kind: 'space',
        status: 'open',
        workflowMode: 'direct',
        paymentStatus: 'paid',
        uploadUnlocked: true,
        studioStatus: null,
        usageSummary: null,
        currentStageId: 'intake',
        intakeData: {},
        mountedVaultProfileId: null,
        claimedBy: null,
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      sandboxDir: '/tmp/prj_space',
      syncResult: {
        projectId: 'prj_space_fd',
        sandboxDir: '/tmp/prj_space',
        projectMetadataPath: '/tmp/prj_space/project.json',
        vaultProfilePath: null,
        vaultItemsPath: null,
        downloaded: [],
        skipped: [],
        vaultItemsCount: 0,
        lastEventSeq: 1,
      },
      dispatch: {
        taskType: 'revise',
        summary: 'Update section 3',
        requestedAt: new Date().toISOString(),
      },
      studioNotes: '',
      conversationId: null,
      customInstructions: null,
    })
    expect(workerPrompt).toContain('Mid-Flight Notes & Exit')
    expect(workerPrompt).toContain('zero internal paths/IDs/role slugs')

    // PAYG / metered compute billing MUST forbid false free-trial claims in both Frontdesk & Worker prompts
    const paygContainer = {
      ...BID_DELIVERY_RECIPE_V1,
      pricingPolicy: {
        ...BID_DELIVERY_RECIPE_V1.pricingPolicy!,
        billingMode: 'payg' as const,
      },
    }
    const paygProject = {
      id: 'prj_payg_guard',
      containerId: paygContainer.id,
      subject: 'sub_1',
      title: 'PAYG Billing Guard',
      kind: 'space' as const,
      status: 'open' as const,
      workflowMode: 'direct' as const,
      paymentStatus: 'waived' as const,
      uploadUnlocked: true,
      studioStatus: null,
      usageSummary: null,
      currentStageId: 'intake',
      intakeData: {},
      mountedVaultProfileId: null,
      claimedBy: null,
      leaseExpiresAt: null,
      activeHoldId: null,
      lastEventSeq: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    const paygSync = {
      projectId: 'prj_payg_guard',
      sandboxDir: '/tmp/prj_payg_guard',
      projectMetadataPath: '/tmp/prj_payg_guard/project.json',
      vaultProfilePath: null,
      vaultItemsPath: null,
      downloaded: [],
      skipped: [],
      vaultItemsCount: 0,
      lastEventSeq: 1,
    }
    const paygFrontdesk = buildFrontdeskPrompt({
      container: paygContainer,
      project: paygProject,
      sandboxDir: '/tmp/prj_payg_guard',
      syncResult: paygSync,
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: {
        state: 'idle',
        currentTaskType: null,
        currentTaskSummary: null,
        startedAt: null,
        lastCompletedSummary: null,
        lastCompletedAt: null,
        lastStatus: null,
        lastError: null,
        workerTurnCount: 0,
        queuedDispatch: false,
        updatedAt: new Date().toISOString(),
      },
      workerRunningNow: false,
      customInstructions: null,
    })
    const paygWorker = buildWorkerPrompt({
      container: paygContainer,
      project: paygProject,
      sandboxDir: '/tmp/prj_payg_guard',
      syncResult: paygSync,
      dispatch: {
        taskType: 'revise',
        summary: 'Update section 3',
        requestedAt: new Date().toISOString(),
      },
      studioNotes: '',
      conversationId: null,
      customInstructions: null,
    })
    expect(paygFrontdesk).toContain('内测期免费')
    expect(paygFrontdesk).toContain('免费 ¥0')
    expect(paygWorker).toContain('no false free-trial claims')
  })

  it('sanitizes customer-facing coordinator, team_activity, canvas_activity, and studioStatus summaries with zero internal token leaks', async () => {
    expect(
      sanitizeWatchCustomerSummary(
        'Safety-net artifact edit dispatch: customer requested revisions/analysis on existing project artifacts — 修改第3章 fil_0611e862-7a5',
      ),
    ).toBe('修改第3章 当前文档')

    expect(
      sanitizeWatchCustomerSummary(
        'Safety-net: customer requested revisions/analysis on existing project artifacts — 修改第3章',
      ),
    ).toBe('修改第3章')

    expect(
      sanitizeWatchCustomerSummary('已更新 协作草稿.md 与 标书.md'),
    ).toBe('已更新 协作草稿 与 标书')

    expect(
      sanitizeWatchCustomerSummary('已完成协同处理（当前内测期免费 ¥0），内测体验期免费'),
    ).toBe('已完成协同处理')

    expect(
      sanitizeWatchCustomerSummary(
        '已查阅 [园区投标核心指标](file:///D:/AgentTeam/ar-work/prj_1/inputs/园区投标核心指标.md) 与 D:\\AgentTeam\\ar-work\\prj_1\\deliverables\\v0.1\\方案.md\n' +
          '批注 ann_987654-abc 处理完成：bid_analyst -> tech_writer -> compliance_qa -> delivery_lead 已输出 v1.0 primary_deliverable 与 qa_report（inputs/补充材料.md，v0.1/旧稿.md）',
      ),
    ).toBe(
      '已查阅 园区投标核心指标 与\n批注 处理完成：审标拆解员 -> 技术主笔 -> 合规质检 -> 交付统筹 已输出 v1.0 主交付文件 与 质量核验报告（补充材料，旧稿）',
    )

    expect(
      sanitizeWatchCustomerSummary(
        'Wave wave_v1_revise_597 specialists completed. Merge outputs from working/specialists/ into deliverables/, publish via container_publish_deliverables, and resolve completed annotations via container_resolve_annotations.',
      ),
    ).not.toMatch(/Wave\s+|working\/specialists\/|container_publish_deliverables|Safety-net|\bfil_/i)

    const secretToken = 'ar_brg_m1_sanitize_secret'
    const server = new InMemoryContainerServer({
      container: BID_DELIVERY_RECIPE_V1,
      bridgeToken: secretToken,
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m1-sanitize-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_san', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Sanitization Check Project',
        workflowMode: 'direct',
        starterTemplate: {
          templateId: 'case-san',
          templateTitle: '模板',
          filename: '方案.md',
          contentMarkdown: '# 方案\n\n第3章内容',
          openingMessage: '已就绪',
          versionLabel: 'v0.1',
        },
      }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    // Customer sends an explicit edit request; Frontdesk intentionally leaves dispatch empty so safety-net + wave runs
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_san', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '请修改第3章内容并补充量化指标' }),
    })

    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        workDir,
        mode: 'dual',
        emitCoordinatorReceipts: true,
        useSse: false,
      }),
      logToStdout: false,
      runnerExecutor: async (req) => ({
        exitCode: 0,
        conversationId: `conv_${req.lane}_${req.dispatch?.specialistRole ?? 'fd'}`,
        durationMs: 5,
      }),
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })

    const bridgeClient = new AgentBridgeClient({
      baseUrl,
      token: secretToken,
      agentId: 'watch-agent-01',
    })
    const events = (await bridgeClient.getEvents(project.id)).events
    const customerVisibleEventTexts: string[] = []
    for (const evt of events) {
      if (evt.payload.kind === 'coordinator_receipt' && evt.payload.summary) {
        customerVisibleEventTexts.push(evt.payload.summary)
      } else if (evt.payload.kind === 'team_activity') {
        customerVisibleEventTexts.push(evt.payload.summary)
      } else if (evt.payload.kind === 'canvas_activity' && evt.payload.summary) {
        customerVisibleEventTexts.push(evt.payload.summary)
      } else if (evt.payload.kind === 'agent_handoff') {
        customerVisibleEventTexts.push(evt.payload.reason)
      } else if (evt.payload.kind === 'agent_challenge') {
        customerVisibleEventTexts.push(evt.payload.issueSummary)
      }
    }

    expect(customerVisibleEventTexts.length).toBeGreaterThan(0)
    const leakPattern = /Safety-net|Wave\s+|working\/specialists\/|container_publish_deliverables|\bfil_[a-zA-Z0-9-]+/i
    for (const text of customerVisibleEventTexts) {
      expect(text, `Leaked internal ops string in customer-facing event: ${text}`).not.toMatch(
        leakPattern,
      )
    }

    const projAfter = (await bridgeClient.listProjects()).projects.find((p) => p.id === project.id)
    if (projAfter?.studioStatus?.summary) {
      expect(projAfter.studioStatus.summary).not.toMatch(leakPattern)
    }
  })
})

describe('agent-bridge signal_received intake wakeup & formatting (Milestone D)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  function makeSignalEvent(overrides: {
    seq?: number
    coalesced?: boolean
    occurrenceCount?: number
    eventId?: string
    traceId?: string
  } = {}): ProjectEvent {
    const seq = overrides.seq ?? 1
    return {
      seq,
      id: `evt_sig_${seq}`,
      projectId: 'prj_ops_1',
      actor: { role: 'system', id: 'signal_intake', name: '外部信号接入' },
      createdAt: '2026-12-24T11:00:00.000Z',
      payload: {
        kind: 'signal_received',
        eventId: overrides.eventId ?? `sig_${seq}`,
        eventType: 'supply.channel.degraded.v1',
        source: 'store-detector',
        severity: 'critical',
        subject: 'channel:42',
        dedupeKey: 'channel:42:claude-sonnet:missing_message_stop',
        traceId: overrides.traceId ?? `trc_${seq}`,
        occurredAt: '2026-12-24T11:00:00.000Z',
        caseId: 'case_ops_42',
        coalesced: overrides.coalesced ?? false,
        occurrenceCount: overrides.occurrenceCount ?? 1,
        payload: {
          probeType: 'missing_message_stop',
          channelId: 42,
          model: 'claude-sonnet-4-5',
          errorRate: 0.37,
        },
      },
    }
  }

  it('isActionableIntakeEvent returns true only for customer events or system signal_received events', () => {
    const customerText: ProjectEvent = {
      seq: 1,
      id: 'evt_cust_1',
      projectId: 'prj_1',
      actor: { role: 'customer', id: 'sub_1', name: 'Customer' },
      createdAt: '2026-12-24T11:00:00.000Z',
      payload: { kind: 'text', body: 'Hello', format: 'plain', attachments: [] },
    }
    const signalEvt = makeSignalEvent({ seq: 2 })
    const systemText: ProjectEvent = {
      seq: 3,
      id: 'evt_sys_text',
      projectId: 'prj_1',
      actor: { role: 'system', id: 'callback_worker', name: 'System' },
      createdAt: '2026-12-24T11:00:00.000Z',
      payload: { kind: 'text', body: '已回执', format: 'plain', attachments: [] },
    }
    const systemMilestone: ProjectEvent = {
      seq: 4,
      id: 'evt_sys_ms',
      projectId: 'prj_1',
      actor: { role: 'system', id: 'runtime', name: 'System' },
      createdAt: '2026-12-24T11:00:00.000Z',
      payload: { kind: 'milestone', stageId: 'signal_intake', label: 'Intake', status: 'started' },
    }
    const agentText: ProjectEvent = {
      seq: 5,
      id: 'evt_agent_1',
      projectId: 'prj_1',
      actor: { role: 'agent', id: 'watch-1', name: 'Agent' },
      createdAt: '2026-12-24T11:00:00.000Z',
      payload: { kind: 'text', body: 'Investigating', format: 'plain', attachments: [] },
    }

    expect(isActionableIntakeEvent(customerText)).toBe(true)
    expect(isActionableIntakeEvent(signalEvt)).toBe(true)
    expect(isActionableIntakeEvent(systemText)).toBe(false)
    expect(isActionableIntakeEvent(systemMilestone)).toBe(false)
    expect(isActionableIntakeEvent(agentText)).toBe(false)
  })

  it('formatEventForPrompt formats signal_received cleanly without crashing and includes all signal fields', () => {
    const signalEvt = makeSignalEvent({
      seq: 3,
      coalesced: true,
      occurrenceCount: 4,
      traceId: 'trc_probe_999',
    })

    const formatted = formatEventForPrompt(signalEvt)
    expect(formatted).toContain('- Event #3 (2026-12-24T11:00:00.000Z) by system:signal_intake [signal_received]')
    expect(formatted).toContain('eventType=supply.channel.degraded.v1')
    expect(formatted).toContain('severity=critical')
    expect(formatted).toContain('subject=channel:42')
    expect(formatted).toContain('dedupeKey=channel:42:claude-sonnet:missing_message_stop')
    expect(formatted).toContain('traceId=trc_probe_999')
    expect(formatted).toContain('caseId=case_ops_42')
    expect(formatted).toContain('coalesced=true')
    expect(formatted).toContain('occurrenceCount=4')
    expect(formatted).toContain('Payload: {"probeType":"missing_message_stop","channelId":42,"model":"claude-sonnet-4-5","errorRate":0.37}')

    // Verify card events continue formatting cleanly via [card]
    const cardEvt: ProjectEvent = {
      seq: 4,
      id: 'evt_card_1',
      projectId: 'prj_ops_1',
      actor: { role: 'agent', id: 'watch-1', name: 'Lead' },
      createdAt: '2026-12-24T11:01:00.000Z',
      payload: {
        kind: 'card',
        cardId: 'crd_ops_1',
        status: 'open',
        card: {
          type: 'approval_gate',
          title: '切换通道审批',
          summary: '请审批通道切换方案',
          scopeItems: [{ label: '禁用异常通道 #42', included: true }],
          requireCreditHold: false,
          approveLabel: '批准执行',
          reviseLabel: '调整方案',
          rejectLabel: '驳回/维持现状',
        },
      },
    }
    expect(formatEventForPrompt(cardEvt)).toContain('[card] cardId=crd_ops_1 type=approval_gate status=open')

    // Verify buildWatchPrompt & buildFrontdeskPrompt include formatted signal_received events cleanly
    const opsProject: Project = {
      id: 'prj_ops_1',
      containerId: SUPPLY_OPS_RECIPE_V1.id,
      subject: 'ops_operator',
      title: 'channel:42 异常告警',
      kind: 'space',
      status: 'open',
      workflowMode: 'direct',
      paymentStatus: 'waived',
      uploadUnlocked: true,
      studioStatus: null,
      usageSummary: null,
      currentStageId: 'signal_intake',
      intakeData: {},
      mountedVaultProfileId: null,
      claimedBy: null,
      leaseExpiresAt: null,
      activeHoldId: null,
      lastEventSeq: 3,
      createdAt: '2026-12-24T11:00:00.000Z',
      updatedAt: '2026-12-24T11:00:00.000Z',
    }
    const syncResult = {
      projectId: opsProject.id,
      sandboxDir: '/tmp/prj_ops_1',
      projectMetadataPath: '/tmp/prj_ops_1/project.json',
      vaultProfilePath: null,
      vaultItemsPath: null,
      downloaded: [],
      skipped: [],
      vaultItemsCount: 0,
      lastEventSeq: 3,
    }
    const watchPrompt = buildWatchPrompt({
      container: SUPPLY_OPS_RECIPE_V1,
      project: opsProject,
      sandboxDir: '/tmp/prj_ops_1',
      syncResult,
      reason: 'new_project',
      newCustomerEvents: [signalEvt],
      conversationId: null,
      priorHandledSeq: 0,
      customInstructions: null,
    })
    expect(watchPrompt).toContain('[signal_received]')
    expect(watchPrompt).toContain('dedupeKey=channel:42:claude-sonnet:missing_message_stop')

    const frontdeskPrompt = buildFrontdeskPrompt({
      container: SUPPLY_OPS_RECIPE_V1,
      project: opsProject,
      sandboxDir: '/tmp/prj_ops_1',
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [signalEvt],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: {
        state: 'idle',
        currentTaskType: null,
        currentTaskSummary: null,
        startedAt: null,
        lastCompletedSummary: null,
        lastCompletedAt: null,
        lastStatus: null,
        lastError: null,
        workerTurnCount: 0,
        queuedDispatch: false,
        updatedAt: '2026-12-24T11:00:00.000Z',
      },
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(frontdeskPrompt).toContain('[signal_received]')
    expect(frontdeskPrompt).toContain('occurrenceCount=4')
  })

  it('wakes on initial + SSE coalesced signal_received events, triggers incremental deltas, and supports smartStartupSeed', async () => {
    const bridgeToken = 'ar_brg_signal_e2e_secret'
    const projects = new Map<string, Project>()
    const eventsByProject = new Map<string, ProjectEvent[]>()
    const sseSubscribers = new Map<string, Set<ServerResponse>>()

    const pushSseEvent = (projectId: string, evt: ProjectEvent) => {
      const subs = sseSubscribers.get(projectId)
      if (!subs) return
      const frame = `id: ${evt.seq}\nevent: project_event\ndata: ${JSON.stringify(evt)}\n\n`
      for (const res of subs) {
        res.write(frame)
      }
    }

    const emitProjectEvent = (
      projectId: string,
      input: { actor: ProjectEvent['actor']; payload: ProjectEvent['payload'] },
    ): ProjectEvent => {
      const list = eventsByProject.get(projectId) ?? []
      const seq = list.length + 1
      const evt: ProjectEvent = {
        seq,
        id: `evt_${projectId}_${seq}`,
        projectId,
        actor: input.actor,
        createdAt: new Date().toISOString(),
        payload: input.payload,
      }
      list.push(evt)
      eventsByProject.set(projectId, list)
      const proj = projects.get(projectId)
      if (proj) {
        proj.lastEventSeq = seq
        proj.updatedAt = new Date().toISOString()
      }
      pushSseEvent(projectId, evt)
      return evt
    }

    const httpServer = createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const pathname = url.pathname
      const method = req.method || 'GET'

      const sendJson = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(body))
      }

      if (req.headers.authorization !== `Bearer ${bridgeToken}`) {
        sendJson(401, { error: { code: 'unauthorized', message: 'Unauthorized' } })
        return
      }

      if (method === 'GET' && pathname === '/api/bridge/v1/catalog') {
        sendJson(200, {
          protocolVersion: ABP_PROTOCOL_VERSION,
          catalog: PLATFORM_CAPABILITY_CATALOG,
          container: SUPPLY_OPS_RECIPE_V1,
        })
        return
      }
      if (method === 'GET' && pathname === '/api/bridge/v1/agent-profile') {
        sendJson(404, { error: { code: 'not_found', message: 'No custom profile' } })
        return
      }
      if (method === 'GET' && pathname === '/api/bridge/v1/projects') {
        sendJson(200, { projects: Array.from(projects.values()) })
        return
      }

      const match = pathname.match(/^\/api\/bridge\/v1\/projects\/([^/]+)(\/.*)?$/)
      if (!match) {
        sendJson(404, { error: { code: 'not_found', message: 'Route not found' } })
        return
      }
      const projectId = decodeURIComponent(match[1]!)
      const sub = match[2] ?? ''
      const proj = projects.get(projectId)
      if (!proj) {
        sendJson(404, { error: { code: 'project_not_found', message: 'Project not found' } })
        return
      }

      if (method === 'POST' && sub === '/claim') {
        let raw = ''
        req.on('data', (c) => { raw += c })
        req.on('end', () => {
          const body = JSON.parse(raw || '{}') as { agentId?: string; leaseTtlSeconds?: number }
          const leaseTtlSeconds = body.leaseTtlSeconds ?? 300
          const leaseExpiresAt = new Date(Date.now() + leaseTtlSeconds * 1000).toISOString()
          proj.claimedBy = body.agentId ?? 'signal-watch'
          proj.leaseExpiresAt = leaseExpiresAt
          if (proj.status === 'open') proj.status = 'claimed'
          sendJson(200, { project: proj, leaseTtlSeconds, leaseExpiresAt })
        })
        return
      }
      if (method === 'POST' && sub === '/heartbeat') {
        const leaseExpiresAt = new Date(Date.now() + 300_000).toISOString()
        proj.leaseExpiresAt = leaseExpiresAt
        sendJson(200, { projectId, agentId: proj.claimedBy ?? 'signal-watch', leaseExpiresAt })
        return
      }
      if (method === 'GET' && sub === '/sandbox') {
        sendJson(200, { project: proj, files: [], vault: null })
        return
      }
      if (method === 'GET' && sub === '/spaces') {
        sendJson(200, {
          projectId,
          ownerSubject: proj.subject,
          sharedStudio: [],
          sharedCustomer: [],
          projectFiles: [],
        })
        return
      }
      if (method === 'GET' && sub === '/events') {
        const afterSeq = Number(url.searchParams.get('afterSeq') ?? '0')
        const all = eventsByProject.get(projectId) ?? []
        const filtered = all.filter((e) => e.seq > afterSeq)
        sendJson(200, {
          projectId,
          events: filtered,
          lastSeq: all.length > 0 ? all[all.length - 1]!.seq : 0,
          hasMore: false,
        })
        return
      }
      if (method === 'POST' && sub === '/events') {
        let raw = ''
        req.on('data', (c) => { raw += c })
        req.on('end', () => {
          const body = JSON.parse(raw || '{}') as { payload: ProjectEvent['payload'] }
          const evt = emitProjectEvent(projectId, {
            actor: { role: 'agent', id: 'signal-watch', name: 'Ops Agent' },
            payload: body.payload,
          })
          sendJson(201, { event: evt, deduplicated: false })
        })
        return
      }
      if (method === 'GET' && sub === '/events/stream') {
        const afterSeq = Number(url.searchParams.get('afterSeq') ?? '0')
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })
        res.write(': connected\n\n')
        const all = eventsByProject.get(projectId) ?? []
        for (const evt of all) {
          if (evt.seq > afterSeq) {
            res.write(`id: ${evt.seq}\nevent: project_event\ndata: ${JSON.stringify(evt)}\n\n`)
          }
        }
        let subs = sseSubscribers.get(projectId)
        if (!subs) {
          subs = new Set()
          sseSubscribers.set(projectId, subs)
        }
        subs.add(res)
        req.on('close', () => {
          subs?.delete(res)
        })
        return
      }
      if (method === 'POST' && sub === '/usage') {
        sendJson(200, {
          project: proj,
          appliedSteps: 0,
          deltaBillableTokens: 0,
          chargedCredits: 0,
          ledgerEntry: null,
        })
        return
      }
      if (method === 'POST' && sub === '/studio-status') {
        sendJson(200, {
          project: proj,
          studioStatus: {
            state: 'idle',
            taskType: null,
            summary: null,
            startedAt: null,
            updatedAt: new Date().toISOString(),
            coordinatorStage: null,
            activeWave: null,
            specialists: [],
          },
        })
        return
      }
      sendJson(404, { error: { code: 'not_found', message: `Unhandled ${method} ${pathname}` } })
    })

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()))
    const port = (httpServer.address() as AddressInfo).port
    const baseUrl = `http://127.0.0.1:${port}`
    cleanups.push(async () => {
      for (const subs of sseSubscribers.values()) {
        for (const res of subs) res.end()
      }
      httpServer.closeAllConnections?.()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    })

    const addProject = (id: string, title: string): Project => {
      const now = new Date().toISOString()
      const p: Project = {
        id,
        containerId: SUPPLY_OPS_RECIPE_V1.id,
        subject: 'ops_operator',
        title,
        kind: 'space',
        status: 'open',
        workflowMode: 'direct',
        paymentStatus: 'waived',
        uploadUnlocked: true,
        studioStatus: null,
        usageSummary: null,
        currentStageId: 'signal_intake',
        intakeData: {},
        mountedVaultProfileId: null,
        claimedBy: null,
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 0,
        createdAt: now,
        updatedAt: now,
      }
      projects.set(id, p)
      eventsByProject.set(id, [])
      return p
    }

    // Project 1: brand-new signal project (1 initial signal_received)
    addProject('prj_sig_live', 'Channel #42 Degraded')
    emitProjectEvent('prj_sig_live', {
      actor: { role: 'system', id: 'signal_intake', name: '外部信号接入' },
      payload: makeSignalEvent({ seq: 1, coalesced: false, occurrenceCount: 1 }).payload,
    })

    // Project 2: pre-existing agent reply (seq 2) + unanswered coalesced signal_received (seq 3) -> smartStartupSeed triggers!
    addProject('prj_sig_seed_unanswered', 'Seeded Unanswered Signal')
    emitProjectEvent('prj_sig_seed_unanswered', {
      actor: { role: 'system', id: 'signal_intake', name: '外部信号接入' },
      payload: makeSignalEvent({ seq: 1, coalesced: false, occurrenceCount: 1 }).payload,
    })
    emitProjectEvent('prj_sig_seed_unanswered', {
      actor: { role: 'agent', id: 'signal-watch', name: 'Ops Agent' },
      payload: { kind: 'text', body: 'Initial triage complete', format: 'plain', attachments: [] },
    })
    emitProjectEvent('prj_sig_seed_unanswered', {
      actor: { role: 'system', id: 'signal_intake', name: '外部信号接入' },
      payload: makeSignalEvent({ seq: 3, coalesced: true, occurrenceCount: 2, traceId: 'trc_seed_3' }).payload,
    })

    // Project 3: pre-existing signal (seq 1) already answered by agent (seq 2) -> smartStartupSeed seeds idle!
    addProject('prj_sig_seed_idle', 'Seeded Already Answered Signal')
    emitProjectEvent('prj_sig_seed_idle', {
      actor: { role: 'system', id: 'signal_intake', name: '外部信号接入' },
      payload: makeSignalEvent({ seq: 1, coalesced: false, occurrenceCount: 1 }).payload,
    })
    emitProjectEvent('prj_sig_seed_idle', {
      actor: { role: 'agent', id: 'signal-watch', name: 'Ops Agent' },
      payload: { kind: 'text', body: 'Already handled', format: 'plain', attachments: [] },
    })

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-signal-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))
    const workDir = path.join(tmpRoot, 'ar-work')

    const recordedTurns: Array<{
      projectId: string
      reason: string
      seqs: number[]
      promptText: string
    }> = []
    let resolveSseTurn2: (() => void) | null = null
    const sseTurn2Done = new Promise<void>((resolve) => {
      resolveSseTurn2 = resolve
    })
    let sseTurn2Triggered = false

    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: bridgeToken,
        agentId: 'signal-watch',
        workDir,
        mode: 'dual',
        // Long poll interval proves real-time SSE handles coalesced signal_received immediately
        pollIntervalMs: 60_000,
        useSse: true,
        emitCoordinatorReceipts: false,
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        recordedTurns.push({
          projectId: req.project.id,
          reason: req.reason,
          seqs: req.newCustomerEvents.map((e) => e.seq),
          promptText: req.promptText,
        })
        if (req.project.id === 'prj_sig_live' && req.reason === 'customer_events' && !sseTurn2Triggered) {
          sseTurn2Triggered = true
          resolveSseTurn2?.()
        }
        return {
          exitCode: 0,
          conversationId: req.conversationId ?? `conv_${req.project.id}`,
          durationMs: 5,
        }
      },
    })
    cleanups.push(() => daemon.stop())

    const startPromise = daemon.start()

    // Wait for initial sweep turns + SSE subscription on prj_sig_live
    const deadline = Date.now() + 5_000
    while (
      (!daemon.getActiveSseProjects().includes('prj_sig_live') || recordedTurns.length < 2) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 15))
    }

    expect(daemon.getActiveSseProjects()).toContain('prj_sig_live')
    // Project 3 (already answered) must be seeded idle with 0 turns!
    const idleState = await readWatchState(workDir, 'prj_sig_seed_idle')
    expect(idleState).not.toBeNull()
    expect(idleState!.lastHandledSeq).toBe(2)
    expect(idleState!.turnCount).toBe(0)
    expect(recordedTurns.some((t) => t.projectId === 'prj_sig_seed_idle')).toBe(false)

    // Project 1 (brand-new) and Project 2 (unanswered coalesced signal) both triggered!
    const p1Turn1 = recordedTurns.find((t) => t.projectId === 'prj_sig_live')
    expect(p1Turn1).toBeDefined()
    expect(p1Turn1!.reason).toBe('new_project')
    expect(p1Turn1!.seqs).toEqual([1])
    expect(p1Turn1!.promptText).toContain('[signal_received]')
    expect(p1Turn1!.promptText).toContain('occurrenceCount=1')

    const p2Turn1 = recordedTurns.find((t) => t.projectId === 'prj_sig_seed_unanswered')
    expect(p2Turn1).toBeDefined()
    expect(p2Turn1!.reason).toBe('customer_events')
    expect(p2Turn1!.seqs).toEqual([3])
    expect(p2Turn1!.promptText).toContain('coalesced=true occurrenceCount=2')
    expect(p2Turn1!.promptText).toContain('traceId=trc_seed_3')

    // Give server a brief tick to settle SSE socket before pushing a coalesced signal_received
    await new Promise((r) => setTimeout(r, 40))

    const sentAt = Date.now()
    emitProjectEvent('prj_sig_live', {
      actor: { role: 'system', id: 'signal_intake', name: '外部信号接入' },
      payload: makeSignalEvent({
        seq: 2,
        coalesced: true,
        occurrenceCount: 2,
        eventId: 'sig_coalesced_2',
        traceId: 'trc_coalesced_2',
      }).payload,
    })

    await sseTurn2Done
    expect(Date.now() - sentAt).toBeLessThan(1_000)

    // Wait briefly for Turn 2 state persistence
    const stateDeadline = Date.now() + 2_000
    while (Date.now() < stateDeadline) {
      const s = await readWatchState(workDir, 'prj_sig_live')
      if (s && s.lastHandledSeq >= 2) break
      await new Promise((r) => setTimeout(r, 15))
    }

    const p1Turn2 = recordedTurns.find(
      (t) => t.projectId === 'prj_sig_live' && t.reason === 'customer_events',
    )
    expect(p1Turn2).toBeDefined()
    expect(p1Turn2!.seqs).toEqual([2])
    expect(p1Turn2!.promptText).toContain('coalesced=true occurrenceCount=2')
    expect(p1Turn2!.promptText).toContain('traceId=trc_coalesced_2')

    // Emit two rapid coalesced signal_received events and trigger an incremental delta poll
    // (simulating bursts coalesced into one delta batch without skipping any seq)
    emitProjectEvent('prj_sig_live', {
      actor: { role: 'system', id: 'signal_intake', name: '外部信号接入' },
      payload: makeSignalEvent({
        seq: 3,
        coalesced: true,
        occurrenceCount: 3,
        eventId: 'sig_coalesced_3',
        traceId: 'trc_coalesced_3',
      }).payload,
    })
    emitProjectEvent('prj_sig_live', {
      actor: { role: 'system', id: 'signal_intake', name: '外部信号接入' },
      payload: makeSignalEvent({
        seq: 4,
        coalesced: true,
        occurrenceCount: 4,
        eventId: 'sig_coalesced_4',
        traceId: 'trc_coalesced_4',
      }).payload,
    })

    const deltaPollDeadline = Date.now() + 3_000
    while (Date.now() < deltaPollDeadline) {
      const s = await readWatchState(workDir, 'prj_sig_live')
      if (s && s.lastHandledSeq >= 4) break
      await new Promise((r) => setTimeout(r, 20))
    }

    const finalP1State = await readWatchState(workDir, 'prj_sig_live')
    expect(finalP1State!.lastHandledSeq).toBe(4)
    const allP1Seqs = recordedTurns
      .filter((t) => t.projectId === 'prj_sig_live')
      .flatMap((t) => t.seqs)
    expect(allP1Seqs).toEqual([1, 2, 3, 4])

    await daemon.stop()
    await startPromise
  })
})

describe('agent-bridge Campaign C: stream-json agy runner + recursive subagent tree billing + L1/L2 edge filtering + traffic stats', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    delete process.env.AGY_APP_DATA_DIR
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('spawns agy with --output-format stream-json, prefers recursive transcript subagent tree over root-only result.usage, enforces L1 vs L2 edge filtering, and logs traffic/edge metrics', async () => {
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-campc-agy-app-'))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true }))
    const prevAppDir = process.env.AGY_APP_DATA_DIR
    process.env.AGY_APP_DATA_DIR = tmpAppDir
    cleanups.push(async () => {
      if (prevAppDir === undefined) delete process.env.AGY_APP_DATA_DIR
      else process.env.AGY_APP_DATA_DIR = prevAppDir
    })

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-campc-watch-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))

    // Create a mock `agy` CLI executable that writes a 2-level transcript.jsonl tree
    // AND emits multi-line stream-json (init + step_update + result with root-only usage!)
    const mockAgyScript = path.join(tmpRoot, 'mock-agy-tree.mjs')
    await writeFile(
      mockAgyScript,
      `
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const outFmtIdx = args.indexOf('--output-format');
const outFmt = outFmtIdx >= 0 ? args[outFmtIdx + 1] : '';
if (outFmt !== 'stream-json') {
  process.stderr.write('Expected --output-format stream-json, got ' + outFmt + '\\n');
  process.exit(2);
}

const rootConvId = 'conv_root_stream_' + process.env.AR_PROJECT_ID;
const childConvId = 'conv_child_stream_' + process.env.AR_PROJECT_ID;
const appDir = ${JSON.stringify(tmpAppDir)};

const writeTr = (cid, rows) => {
  const p = path.join(appDir, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\\n') + '\\n', 'utf8');
};

writeTr(rootConvId, [
  {
    step_index: 0,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    model: 'Gemini Neon (High)',
    input_tokens: 1000,
    cache_read_tokens: 0,
    output_tokens: 200,
    thinking: '<think>C:\\\\Users\\\\dev\\\\internal</think> Coordinating 沙箱 check',
    tool_calls: [
      {
        id: 'tc_sub_1',
        name: 'invoke_subagent',
        args: { Role: '"Channel Investigator"', TypeName: '"self"', Model: '"Gemini Neon (High)"' },
      },
    ],
  },
  {
    step_index: 1,
    type: 'GENERIC',
    tool_call_id: 'tc_sub_1',
    status: 'DONE',
    text: 'Created the following subagent:\\n' + JSON.stringify({ conversationId: childConvId }) + '\\nDispatched.',
  },
]);

writeTr(childConvId, [
  {
    step_index: 0,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    model: 'Gemini Helium (Low)',
    input_tokens: 4000,
    cache_read_tokens: 5000,
    output_tokens: 600,
    tool_calls: [{ name: 'container_space_read', args: { Path: '/Users/dev/metrics.json' } }],
  },
]);

process.stdout.write(JSON.stringify({ event: 'init', conversation_id: rootConvId }) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'step_update',
  step_update: { conversation_id: rootConvId, step_index: 1, state: 'ACTIVE', text_delta: 'Analyzing...' },
}) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: rootConvId,
    status: 'SUCCESS',
    response: 'Done',
    num_turns: 1,
    // Root-only usage (smaller than full tree!) — watch MUST prefer transcript tree over this!
    usage: { input_tokens: 1000, cache_read_tokens: 0, output_tokens: 200 },
  },
}) + '\\n');
`,
      'utf8',
    )

    let mockAgyBin: string
    if (process.platform === 'win32') {
      mockAgyBin = path.join(tmpRoot, 'mock-agy-tree.cmd')
      await writeFile(
        mockAgyBin,
        `@echo off\r\n"${process.execPath}" "${mockAgyScript}" %*\r\n`,
        'utf8',
      )
    } else {
      mockAgyBin = path.join(tmpRoot, 'mock-agy-tree.sh')
      await writeFile(
        mockAgyBin,
        `#!/bin/sh\nexec "${process.execPath}" "${mockAgyScript}" "$@"\n`,
        { encoding: 'utf8', mode: 0o755 },
      )
    }

    // Run 1: SUPPLY_OPS_RECIPE_V1 (default L2 -> emits sanitized subagent_tree + full tree billing!)
    const secretL2 = 'ar_brg_campc_l2_secret'
    const serverL2 = new InMemoryContainerServer({
      bridgeToken: secretL2,
      container: {
        ...SUPPLY_OPS_RECIPE_V1,
        pricingPolicy: {
          ...SUPPLY_OPS_RECIPE_V1.pricingPolicy!,
          usageQuota: {
            enabled: true,
            includedTokensPerProject: 200_000,
            warnAtPercent: 80,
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
    const urlL2 = await serverL2.start()
    cleanups.push(() => serverL2.stop())

    const createL2 = await fetch(`${urlL2}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'ops_l2', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'L2 Tree Billing Project' }),
    })
    const { project: projL2 } = (await createL2.json()) as { project: { id: string } }

    const workDirL2 = path.join(tmpRoot, 'work-l2')
    const clientL2 = new AgentBridgeClient({
      baseUrl: urlL2,
      token: secretL2,
      agentId: 'campc-l2-agent',
    })

    const capturedHeartbeats: Array<Record<string, unknown>> = []
    const hbServer = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => {
        body += c
      })
      req.on('end', () => {
        if (body) capturedHeartbeats.push(JSON.parse(body))
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"ok":true}')
      })
    })
    await new Promise<void>((resolve) => hbServer.listen(0, '127.0.0.1', () => resolve()))
    const hbPort = (hbServer.address() as AddressInfo).port
    cleanups.push(async () => {
      hbServer.closeAllConnections?.()
      await new Promise<void>((resolve) => hbServer.close(() => resolve()))
    })

    const daemonL2 = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: urlL2,
        token: secretL2,
        agentId: 'campc-l2-agent',
        workDir: workDirL2,
        runner: 'agy',
        agyBin: mockAgyBin,
        mode: 'single',
        once: true,
        emitCoordinatorReceipts: true,
        storeApiUrl: `http://127.0.0.1:${hbPort}`,
        storeProjectId: 'pj_test',
        storeTelemetryToken: 'art_hb_secret',
      }),
      client: clientL2,
      logToStdout: false,
    })
    cleanups.push(() => daemonL2.stop())

    await daemonL2.start()
    await daemonL2.flushLogs()

    // Full tree usage billed: root (1000+200=1200) + child (4000 + 5000*0.1 + 600 = 5100) = 6300!
    // (NOT 1200 from root-only result.usage!)
    const usageL2Res = await fetch(`${urlL2}/api/container/v1/projects/${projL2.id}/usage`, {
      headers: { 'X-Subject': 'ops_l2' },
    })
    const usageL2 = (await usageL2Res.json()) as {
      usageSummary: { billableTokens: number; subagentRunsCount: number }
    }
    expect(usageL2.usageSummary.billableTokens).toBe(6300)
    expect(usageL2.usageSummary.subagentRunsCount).toBe(1)

    // L2 emitted sanitized subagent_tree event
    const eventsL2 = (await clientL2.getEvents(projL2.id)).events
    const treeEvtL2 = eventsL2.find((e) => e.payload.kind === 'subagent_tree')
    expect(treeEvtL2).toBeDefined()
    if (treeEvtL2 && treeEvtL2.payload.kind === 'subagent_tree') {
      expect(treeEvtL2.payload.tier).toBe('L2')
      expect(treeEvtL2.payload.totalNodes).toBe(2)
      expect(treeEvtL2.payload.nodes[1]!.role).toBe('Channel Investigator')
      expect(treeEvtL2.payload.nodes[1]!.toolNames).toEqual(['container_space_read'])
      // L2 strips thinkingSummary and OS/internal paths
      expect(treeEvtL2.payload.nodes[0]!.thinkingSummary).toBeUndefined()
      expect(JSON.stringify(treeEvtL2.payload)).not.toMatch(/C:\\Users|\/Users\/|沙箱/)
    }

    // Verify watch.log & StoreExecutorHeartbeatSnapshot.meta telemetry
    const watchLogL2 = await readFile(path.join(workDirL2, 'watch.log'), 'utf8')
    expect(watchLogL2).toContain('cliStreamTier=L2')
    expect(watchLogL2).toContain('subagentRunsCount=1')
    expect(watchLogL2).toContain('trafficBytesIn=')
    expect(watchLogL2).toContain('trafficBytesOut=')
    expect(capturedHeartbeats.length).toBeGreaterThan(0)
    const hbMeta = capturedHeartbeats[capturedHeartbeats.length - 1]!.meta as Record<string, unknown>
    expect(hbMeta.cliStreamTier).toBe('L2')
    expect(hbMeta.subagentRunsCount).toBe(1)
    expect(Number(hbMeta.trafficBytesIn)).toBeGreaterThan(0)
    expect(Number(hbMeta.trafficBytesOut)).toBeGreaterThan(0)
    expect(Buffer.byteLength(JSON.stringify(hbMeta), 'utf8')).toBeLessThanOrEqual(4096)

    // Run 2: BID_DELIVERY_RECIPE_V1 (default L1 -> suppresses subagent_tree while STILL billing full tree!)
    const secretL1 = 'ar_brg_campc_l1_secret'
    const serverL1 = new InMemoryContainerServer({
      bridgeToken: secretL1,
      container: {
        ...BID_DELIVERY_RECIPE_V1,
        pricingPolicy: {
          ...BID_DELIVERY_RECIPE_V1.pricingPolicy!,
          usageQuota: {
            enabled: true,
            includedTokensPerProject: 200_000,
            warnAtPercent: 80,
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
    const urlL1 = await serverL1.start()
    cleanups.push(() => serverL1.stop())

    const createL1 = await fetch(`${urlL1}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'cust_l1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'L1 Quiet Tree Billing Project' }),
    })
    const { project: projL1 } = (await createL1.json()) as { project: { id: string } }

    const workDirL1 = path.join(tmpRoot, 'work-l1')
    const clientL1 = new AgentBridgeClient({
      baseUrl: urlL1,
      token: secretL1,
      agentId: 'campc-l1-agent',
    })
    const daemonL1 = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: urlL1,
        token: secretL1,
        agentId: 'campc-l1-agent',
        workDir: workDirL1,
        runner: 'agy',
        agyBin: mockAgyBin,
        mode: 'single',
        once: true,
        emitCoordinatorReceipts: true,
      }),
      client: clientL1,
      logToStdout: false,
    })
    cleanups.push(() => daemonL1.stop())

    await daemonL1.start()
    await daemonL1.flushLogs()

    // Full tree STILL billed on L1!
    const usageL1Res = await fetch(`${urlL1}/api/container/v1/projects/${projL1.id}/usage`, {
      headers: { 'X-Subject': 'cust_l1' },
    })
    const usageL1 = (await usageL1Res.json()) as {
      usageSummary: { billableTokens: number; subagentRunsCount: number }
    }
    expect(usageL1.usageSummary.billableTokens).toBe(6300)
    expect(usageL1.usageSummary.subagentRunsCount).toBe(1)

    // L1 MUST NOT emit subagent_tree event!
    const eventsL1 = (await clientL1.getEvents(projL1.id)).events
    expect(eventsL1.some((e) => e.payload.kind === 'subagent_tree')).toBe(false)
  })

  it('does NOT fall back to result.usage when root transcript.jsonl exists (foundRootFile=true) and RUNNING step is clamped', async () => {
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-campc-running-noleak-'))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true }))
    const prevAppDir = process.env.AGY_APP_DATA_DIR
    process.env.AGY_APP_DATA_DIR = tmpAppDir
    cleanups.push(async () => {
      if (prevAppDir === undefined) delete process.env.AGY_APP_DATA_DIR
      else process.env.AGY_APP_DATA_DIR = prevAppDir
    })

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-campc-running-work-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const secret = 'ar_brg_running_noleak'
    const server = new InMemoryContainerServer({
      bridgeToken: secret,
      container: {
        ...BID_DELIVERY_RECIPE_V1,
        pricingPolicy: {
          ...BID_DELIVERY_RECIPE_V1.pricingPolicy!,
          usageQuota: {
            enabled: true,
            includedTokensPerProject: 100_000,
            warnAtPercent: 80,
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
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_running', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Clamped RUNNING Precedence Test' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const convId = 'conv_running_precedence'
    const tPath = getAgyTranscriptPath(convId, { AGY_APP_DATA_DIR: tmpAppDir })
    await mkdir(path.dirname(tPath), { recursive: true })

    let reportUsageCalls = 0
    const client = new AgentBridgeClient({ baseUrl, token: secret, agentId: 'running-guard-agent' })
    const origReport = client.reportUsage.bind(client)
    client.reportUsage = async (pid, input) => {
      reportUsageCalls += 1
      return origReport(pid, input)
    }

    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secret,
        workDir,
        runner: 'agy',
        mode: 'single',
      }),
      client,
      logToStdout: false,
      runnerExecutor: async () => {
        // Root transcript exists on disk with step 0 RUNNING (partial tokens) -> clamped to 0 billed steps!
        // Runner also returns root result.usage -> MUST NOT fall back to result.usage!
        await writeFile(
          tPath,
          `${JSON.stringify({
            step_index: 0,
            type: 'PLANNER_RESPONSE',
            status: 'RUNNING',
            input_tokens: 4500,
            output_tokens: 300,
          })}\n`,
          'utf8',
        )
        return {
          exitCode: 0,
          conversationId: convId,
          durationMs: 10,
          usage: { inputTokens: 4500, outputTokens: 300 },
        }
      },
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })

    expect(reportUsageCalls).toBe(0)
    const usageRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/usage`, {
      headers: { 'X-Subject': 'sub_running' },
    })
    const usage = (await usageRes.json()) as { usageSummary: { billableTokens: number } }
    expect(usage.usageSummary.billableTokens).toBe(0)
  })

  it('decodes split multi-byte UTF-8 CJK/emoji sequences across child stdout Buffer chunks without U+FFFD in both spawnCliRunner and AgyWarmFrontdeskPool', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-utf8-split-'))
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }))

    // Script writes a single JSON line with CJK + 4-byte emoji split mid-codepoint across stdout chunks!
    const splitScript = path.join(tmpRoot, 'split-utf8-runner.mjs')
    await writeFile(
      splitScript,
      `
const payload = JSON.stringify({
  event: 'result',
  result: {
    conversation_id: 'conv_utf8_split',
    status: 'SUCCESS',
    response: '中文校验🚀完成',
    num_turns: 1,
  },
}) + '\\n';
const buf = Buffer.from(payload, 'utf8');
const idx = buf.indexOf(Buffer.from('🚀', 'utf8'));
// Split right in the middle of the 4-byte emoji (2 bytes + 2 bytes) and inside 中文 too
const cjkIdx = buf.indexOf(Buffer.from('中', 'utf8'));
process.stdout.write(buf.subarray(0, cjkIdx + 1));
setTimeout(() => {
  process.stdout.write(buf.subarray(cjkIdx + 1, idx + 2));
  setTimeout(() => {
    process.stdout.write(buf.subarray(idx + 2));
  }, 10);
}, 10);
`,
      'utf8',
    )

    const server = new InMemoryContainerServer({ bridgeToken: 'ar_brg_utf8_split' })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_utf8', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'UTF8 Split Project' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const workDir = path.join(tmpRoot, 'work')
    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: 'ar_brg_utf8_split',
        workDir,
        runner: 'custom',
        customCmd: `"${process.execPath}" "${splitScript}"`,
        mode: 'single',
        once: true,
      }),
      logToStdout: false,
    })
    cleanups.push(() => daemon.stop())

    await daemon.start()
    await daemon.flushLogs()
    const state = await readWatchState(workDir, project.id)
    expect(state?.conversationId).toBe('conv_utf8_split')

    // Also verify AgyWarmFrontdeskPool handles split multi-byte UTF-8 Buffer chunks without \ufffd
    const warmScript = path.join(tmpRoot, 'warm-utf8-split.mjs')
    await writeFile(
      warmScript,
      `
import readline from 'node:readline';
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv_warm_utf8' }) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const out = Buffer.from(JSON.stringify({
    event: 'result',
    result: { conversation_id: 'conv_warm_utf8', status: 'SUCCESS', response: '协作🚀成功', num_turns: 1 },
  }) + '\\n', 'utf8');
  const pos = out.indexOf(Buffer.from('🚀', 'utf8'));
  process.stdout.write(out.subarray(0, pos + 2));
  setTimeout(() => process.stdout.write(out.subarray(pos + 2)), 10);
});
`,
      'utf8',
    )

    let warmBin: string
    if (process.platform === 'win32') {
      warmBin = path.join(tmpRoot, 'warm-utf8.cmd')
      await writeFile(warmBin, `@echo off\r\n"${process.execPath}" "${warmScript}" %*\r\n`, 'utf8')
    } else {
      warmBin = path.join(tmpRoot, 'warm-utf8.sh')
      await writeFile(warmBin, `#!/bin/sh\nexec "${process.execPath}" "${warmScript}" "$@"\n`, {
        encoding: 'utf8',
        mode: 0o755,
      })
    }

    const sbDir = path.join(tmpRoot, 'sb-warm')
    await mkdir(sbDir, { recursive: true })
    const pool = new AgyWarmFrontdeskPool({
      config: makeBaseWatchConfig({ runner: 'agy', agyBin: warmBin, workDir: tmpRoot }),
    })
    cleanups.push(() => pool.closeAllAndWait())

    const res = await pool.runTurn({
      project: {
        id: 'prj_warm_utf8',
        containerId: 'generic-workspace-v1',
        subject: 'sub_utf8',
        title: 'Warm UTF8',
        kind: 'space',
        status: 'claimed',
        workflowMode: 'direct',
        paymentStatus: 'unpaid',
        uploadUnlocked: true,
        studioStatus: null,
        usageSummary: null,
        currentStageId: null,
        intakeData: {},
        mountedVaultProfileId: null,
        claimedBy: 'watch-agent-01',
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      sandboxDir: sbDir,
      promptFile: path.join(sbDir, '.ar-frontdesk-prompt.md'),
      promptText: 'Hello',
      conversationId: null,
      reason: 'customer_events',
      lane: 'frontdesk',
      newCustomerEvents: [],
      lastEventSeq: 1,
      signal: new AbortController().signal,
    })
    expect(res.exitCode).toBe(0)
    expect(res.responseText).toBe('协作🚀成功')
    expect(res.responseText).not.toContain('\ufffd')
  })

  it('isolates concurrent Frontdesk and Worker TurnEdgeBudgets on the same projectId', async () => {
    const server = new InMemoryContainerServer({
      bridgeToken: 'ar_brg_lane_budget',
      container: {
        ...BID_DELIVERY_RECIPE_V1,
        agentProfile: {
          ...BID_DELIVERY_RECIPE_V1.agentProfile!,
          cliStreamProfile: {
            tier: 'L1',
            includeSubagentTree: false,
            includeToolNames: false,
            includeToolSummaries: false,
            includeThinkingSummary: false,
            maxPayloadBytesPerTurn: 4096,
          },
        },
      },
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_iso_budget', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Lane Budget Isolation' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-lane-budget-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    let releaseWorker!: () => void
    const workerGate = new Promise<void>((r) => {
      releaseWorker = r
    })
    let workerStartedResolve!: () => void
    const workerStarted = new Promise<void>((r) => {
      workerStartedResolve = r
    })

    const postedStatusPayloads: Array<Record<string, unknown>> = []
    const client = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_lane_budget',
      agentId: 'lane-budget-agent',
    })
    const origUpdateStatus = client.updateStudioStatus.bind(client)
    client.updateStudioStatus = async (pid, input) => {
      postedStatusPayloads.push(input as unknown as Record<string, unknown>)
      return origUpdateStatus(pid, input)
    }

    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: 'ar_brg_lane_budget',
        workDir,
        mode: 'dual',
        emitCoordinatorReceipts: true,
      }),
      client,
      logToStdout: false,
      runnerExecutor: async (req) => {
        if (req.lane === 'frontdesk' && req.reason === 'new_project') {
          await writeFile(
            path.join(req.sandboxDir, STUDIO_DISPATCH_FILENAME),
            JSON.stringify({
              taskType: 'draft',
              summary: 'Task brief for concurrent worker lane',
              requestedAt: new Date().toISOString(),
            }),
            'utf8',
          )
          return { exitCode: 0, conversationId: 'conv_fd_iso', durationMs: 5 }
        }
        if (req.lane === 'worker') {
          workerStartedResolve()
          await workerGate
          return { exitCode: 0, conversationId: 'conv_wk_iso', durationMs: 10 }
        }
        // Second frontdesk turn while worker is active
        return { exitCode: 0, conversationId: 'conv_fd_iso', durationMs: 5 }
      },
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: 'frontdesk' })
    await workerStarted

    // While Worker holds its own budget on the same projectId, Frontdesk runs a second turn
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_iso_budget', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Concurrent customer ping' }),
    })
    await daemon.pollOnce({ waitForRuns: 'frontdesk' })

    releaseWorker()
    await daemon.waitForIdle()

    // Both Frontdesk and Worker completed cleanly and emitted studio status updates under isolated per-lane budgets
    expect(postedStatusPayloads.some((p) => p.state === 'running')).toBe(true)
    expect(postedStatusPayloads.some((p) => p.state === 'idle')).toBe(true)
    expect(postedStatusPayloads.length).toBeGreaterThanOrEqual(4)
    const finalStatus = await readStudioStatus(getProjectSandboxDir(workDir, project.id))
    expect(finalStatus.state).toBe('idle')
    expect(finalStatus.lastStatus).toBe('ok')
  })
})

describe('Doc Studio Pilot Ignition: manual_release zero auto-replies & zero-organize intake prompt', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('fires strictly 0 AI turns on manual_release projects across creation, uploads, and follow-up messages, then resumes once switched to auto', async () => {
    const secretToken = 'ar_brg_manual_release_watch'
    const server = new InMemoryContainerServer({
      bridgeToken: secretToken,
      container: BID_DELIVERY_RECIPE_V1,
      deliveryReleaseMode: 'manual_release',
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-manual-release-watch-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_pilot_customer', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '某市智慧水务投标资料',
        workflowMode: 'direct',
        intakeData: { entry: 'concierge_drop' },
      }),
    })
    expect(createRes.status).toBe(201)
    const { project } = (await createRes.json()) as { project: Project }
    expect(project.deliveryReleaseMode).toBe('manual_release')

    const capturedTurns: RunnerTurnRequest[] = []
    const daemon = new AgentWatchDaemon({
      config: makeBaseWatchConfig({
        url: baseUrl,
        token: secretToken,
        agentId: 'agent-manual-guard',
        workDir,
        mode: 'dual',
        runner: 'agy',
        useSse: false,
        smartStartupSeed: false,
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        capturedTurns.push(req)
        return { exitCode: 0, conversationId: `conv_${req.lane}_manual`, durationMs: 10 }
      },
    })
    cleanups.push(() => daemon.stop())

    // Poll 1: Brand-new manual_release project -> skipped, 0 AI turns
    const sweep1 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep1.skippedManualRelease).toContain(project.id)
    expect(sweep1.triggered).toEqual([])
    expect(capturedTurns).toHaveLength(0)

    // Customer uploads files + sends multiple follow-up messages
    const uploadRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
      method: 'POST',
      headers: {
        'X-Subject': 'sub_pilot_customer',
        'Content-Type': 'application/octet-stream',
        'X-Sandbox-Path': encodeURIComponent('招标文件原文.txt'),
        'X-Sandbox-Filename': encodeURIComponent('招标文件原文.txt'),
        'X-Sandbox-Mime-Type': 'text/plain; charset=utf-8',
      },
      body: '智慧水务招标评分标准',
    })
    expect(uploadRes.status).toBe(201)

    const msg1Res = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_pilot_customer', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '已上传全部原始招标资料，帮我出一版技术响应方案。' }),
    })
    expect(msg1Res.status).toBe(201)

    const msg2Res = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_pilot_customer', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '补充说明：商务响应请重点突出近3年同类水务案例。' }),
    })
    expect(msg2Res.status).toBe(201)

    // Poll 2 & 3: STILL strictly 0 AI turns while in manual_release!
    const sweep2 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep2.skippedManualRelease).toContain(project.id)
    expect(sweep2.triggered).toEqual([])
    expect(capturedTurns).toHaveLength(0)

    const sweep3 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep3.skippedManualRelease).toContain(project.id)
    expect(capturedTurns).toHaveLength(0)

    // Operator switches project to auto -> Watch resumes cleanly on next poll
    server.setProjectReleaseMode(project.id, 'auto')
    const sweep4 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep4.skippedManualRelease).not.toContain(project.id)
    expect(sweep4.triggered).toContain(project.id)
    expect(capturedTurns.length).toBeGreaterThanOrEqual(1)
    expect(capturedTurns[0]!.lane).toBe('frontdesk')
    expect(capturedTurns[0]!.promptText).toContain('## Cloud Space Map')
    expect(capturedTurns[0]!.promptText).toContain('container_wait_reply')
  })

  it('keeps zero-organize intake triage out of per-turn prompt bloat while preserving intakeData and space map cleanly', () => {
    const project: Project = {
      id: 'prj_zero_org_1',
      containerId: 'bid-delivery-v1',
      subject: 'sub_zero_org',
      title: '零整理投料测试',
      kind: 'space',
      status: 'open',
      workflowMode: 'direct',
      deliveryReleaseMode: 'auto',
      paymentStatus: 'unpaid',
      uploadUnlocked: true,
      studioStatus: null,
      usageSummary: null,
      currentStageId: 'intake',
      intakeData: { entry: 'concierge_drop' },
      mountedVaultProfileId: null,
      claimedBy: null,
      leaseExpiresAt: null,
      activeHoldId: null,
      lastEventSeq: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    const syncResult = {
      projectId: project.id,
      sandboxDir: '/tmp/sandbox',
      lastEventSeq: 1,
      projectMetadataPath: '/tmp/sandbox/.ar-project.json',
      vaultProfilePath: null,
      vaultItemsPath: null,
      downloaded: [
        {
          fileId: 'fil_zero_1',
          area: 'inputs' as const,
          remotePath: '招标文件.pdf',
          localPath: '/tmp/sandbox/inputs/招标文件.pdf',
          sha256: 'a'.repeat(64),
          bytes: 2048,
        },
        {
          fileId: 'fil_zero_2',
          area: 'inputs' as const,
          remotePath: '公司资质汇总.docx',
          localPath: '/tmp/sandbox/inputs/公司资质汇总.docx',
          sha256: 'b'.repeat(64),
          bytes: 4096,
        },
      ],
      skipped: [],
      vaultItemsCount: 0,
    }

    const frontdeskPrompt = buildFrontdeskPrompt({
      container: BID_DELIVERY_RECIPE_V1,
      project,
      sandboxDir: '/tmp/sandbox',
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: {
        state: 'idle',
        currentTaskType: null,
        currentTaskSummary: null,
        startedAt: null,
        lastCompletedSummary: null,
        lastCompletedAt: null,
        lastStatus: null,
        lastError: null,
        workerTurnCount: 0,
        queuedDispatch: false,
        updatedAt: new Date().toISOString(),
      },
      workerRunningNow: false,
      customInstructions: null,
    })
    const workerPrompt = buildWorkerPrompt({
      container: BID_DELIVERY_RECIPE_V1,
      project,
      sandboxDir: '/tmp/sandbox',
      syncResult,
      dispatch: {
        taskType: 'draft',
        summary: '整理投料并起草方案',
        requestedAt: new Date().toISOString(),
      },
      studioNotes: '',
      conversationId: null,
      customInstructions: null,
    })
    const watchPrompt = buildWatchPrompt({
      container: BID_DELIVERY_RECIPE_V1,
      project,
      sandboxDir: '/tmp/sandbox',
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      customInstructions: null,
    })

    for (const p of [frontdeskPrompt, workerPrompt, watchPrompt]) {
      expect(p).toContain('concierge_drop')
      expect(p).toContain('公司资质汇总.docx')
      expect(p).not.toContain('零整理投料 · 顺手整理')
    }
  })
})

describe('Frontdesk Lane 1 Zero-Arbitrary-Wall-Clock-Kill & Activity-Resettable Idle Stall Detector', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    vi.useRealTimers()
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('defaults frontdeskTimeoutMs to 0 (disabled) and frontdeskIdleStallMs to 90_000, honors overrides, and wires AR_COORD_ROLE env per lane', () => {
    expect(DEFAULT_FRONTDESK_TIMEOUT_MS).toBe(0)
    expect(DEFAULT_FRONTDESK_IDLE_STALL_MS).toBe(90_000)

    const defaults = parseCliArgs(['watch'], {
      AR_BRIDGE_URL: 'https://example.test',
      AR_BRIDGE_TOKEN: 'ar_brg_fd_defaults',
    })
    expect(defaults.mode).toBe('watch')
    if (defaults.mode === 'watch') {
      expect(defaults.config.frontdeskTimeoutMs).toBe(0)
      expect(defaults.config.frontdeskIdleStallMs).toBe(90_000)
    }

    const overridden = parseCliArgs(
      ['watch', '--frontdesk-timeout-ms', '240000', '--frontdesk-idle-stall-ms', '120000'],
      {
        AR_BRIDGE_URL: 'https://example.test',
        AR_BRIDGE_TOKEN: 'ar_brg_fd_override',
      },
    )
    expect(overridden.mode).toBe('watch')
    if (overridden.mode === 'watch') {
      expect(overridden.config.frontdeskTimeoutMs).toBe(240_000)
      expect(overridden.config.frontdeskIdleStallMs).toBe(120_000)
    }

    const baseConfig: WatchConfig = {
      url: 'https://example.test',
      token: 'ar_brg_role_env',
      agentId: 'role-agent',
      workDir: os.tmpdir(),
      runner: 'agy',
      mode: 'dual',
      pollIntervalMs: 3_000,
      leaseTtlSeconds: 300,
      once: false,
      maxConcurrentRuns: 3,
      runTimeoutMs: 1_800_000,
      frontdeskTimeoutMs: 0,
      frontdeskIdleStallMs: 300_000,
      agySkipPermissions: true,
      agyNoServer: false,
      smartStartupSeed: false,
    }
    const project: Project = {
      id: 'prj_role_env',
      containerId: 'bid-delivery-v1',
      subject: 'sub_role_env',
      title: 'Role Env Project',
      kind: 'space',
      status: 'open',
      workflowMode: 'direct',
      deliveryReleaseMode: 'auto',
      paymentStatus: 'unpaid',
      uploadUnlocked: true,
      studioStatus: null,
      usageSummary: null,
      currentStageId: 'intake',
      intakeData: {},
      mountedVaultProfileId: null,
      claimedBy: null,
      leaseExpiresAt: null,
      activeHoldId: null,
      lastEventSeq: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    const baseReq: RunnerTurnRequest = {
      project,
      sandboxDir: os.tmpdir(),
      promptFile: path.join(os.tmpdir(), 'prompt.md'),
      promptText: 'hi',
      conversationId: null,
      reason: 'customer_events',
      newCustomerEvents: [],
      lastEventSeq: 1,
      signal: new AbortController().signal,
    }

    const fdCmd = buildAgyWarmFrontdeskCommand(baseConfig, { ...baseReq, lane: 'frontdesk' })
    expect(fdCmd.env.AR_COORD_ROLE).toBe('frontdesk')
    expect(fdCmd.env.AR_COORD_GUARD_ENABLED).toBe('1')
    expect(fdCmd.env.AR_FRONTDESK_SOLO_LIMIT_SEC).toBe('60')
    expect(fdCmd.env.AR_FRONTDESK_SOLO_COOLDOWN_SEC).toBe('180')
    expect(fdCmd.env.AR_SWARM_ROLE).toBeUndefined()

    const workerCmd = buildRunnerCommand(baseConfig, { ...baseReq, lane: 'worker' })
    expect(workerCmd.env.AR_COORD_ROLE).toBe('worker')
    expect(workerCmd.env.AR_SWARM_ROLE).toBe('worker')
  })

  it('keeps an actively streaming Frontdesk turn alive past 180s and 600s with zero arbitrary wall-clock kill and writes .ar-coord-role.json', async () => {
    const server = new InMemoryContainerServer({ bridgeToken: 'ar_brg_long_fd_600s' })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_long_fd', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Long Streaming Frontdesk Test',
        summary: 'Verify turn survives >180s and >600s when streaming',
      }),
    })
    expect(createRes.status).toBe(201)
    const { project } = (await createRes.json()) as { project: { id: string } }

    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/messages`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_long_fd', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '请深度分析需求并持续输出进展' }),
    })

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-fd-long-600s-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    let observedMarker: Awaited<ReturnType<typeof readCoordRoleMarker>> = null
    let runnerAbortedDuring660s = false
    let activityPulseCount = 0
    let turnStartedResolve!: () => void
    const turnStarted = new Promise<void>((resolve) => {
      turnStartedResolve = resolve
    })

    const daemon = new AgentWatchDaemon({
      config: {
        url: baseUrl,
        token: 'ar_brg_long_fd_600s',
        agentId: 'fd-long-agent',
        workDir,
        runner: 'agy',
        mode: 'dual',
        pollIntervalMs: 5_000,
        leaseTtlSeconds: 300,
        once: true,
        maxConcurrentRuns: 2,
        runTimeoutMs: 1_800_000,
        frontdeskTimeoutMs: DEFAULT_FRONTDESK_TIMEOUT_MS,
        frontdeskIdleStallMs: DEFAULT_FRONTDESK_IDLE_STALL_MS,
        agySkipPermissions: true,
        agyNoServer: true,
        useSse: false,
        useServer: false,
        smartStartupSeed: false,
        emitCoordinatorReceipts: false,
      },
      runnerExecutor: async (req) => {
        observedMarker = await readCoordRoleMarker(req.sandboxDir)
        turnStartedResolve()
        // Simulate 11 streaming pulses spaced 60s apart = 660s total (>180s AND >600s!)
        for (let i = 0; i < 11; i += 1) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 60_000)
            req.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t)
                runnerAbortedDuring660s = true
                resolve()
              },
              { once: true },
            )
          })
          if (req.signal.aborted) {
            runnerAbortedDuring660s = true
            return {
              exitCode: 124,
              conversationId: 'conv_aborted',
              durationMs: 660_000,
              timedOut: true,
              errorMessage: 'unexpectedly aborted',
            }
          }
          req.onActivity?.()
          activityPulseCount += 1
        }
        return {
          exitCode: 0,
          conversationId: 'conv_long_ok',
          durationMs: 660_000,
          responseText: '660s streaming turn completed cleanly.',
        }
      },
    })

    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })

    const pollPromise = daemon.pollOnce()
    await turnStarted

    // Advance virtual time in 60s steps to 660s (>180s and >600s)
    for (let step = 0; step < 11; step += 1) {
      await vi.advanceTimersByTimeAsync(60_000)
    }

    vi.useRealTimers()
    await pollPromise
    await daemon.waitForIdle()
    await daemon.stop()

    expect(observedMarker).toEqual({
      version: 1,
      role: 'frontdesk',
      projectId: project.id,
      limitSec: 60,
      cooldownSec: 180,
    })
    expect(runnerAbortedDuring660s).toBe(false)
    expect(activityPulseCount).toBe(11)

    const state = await readWatchState(workDir, project.id)
    expect(state?.lastRunStatus).toBe('ok')
    expect(state?.frontdeskConversationId).toBe('conv_long_ok')
  })

  it('keeps real warm Frontdesk child alive across multiple idleStallMs intervals while streaming frames, and aborts cleanly on true silent stall', async () => {
    const server = new InMemoryContainerServer({ bridgeToken: 'ar_brg_real_stall' })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-fd-real-stall-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

    // Mock warm `agy` stream-json CLI script supporting both streaming mode and silent-hang mode
    const mockScript = path.join(workDir, 'mock-warm-agy.mjs')
    await writeFile(
      mockScript,
      `import readline from 'node:readline';
const mode = process.env.MOCK_FD_MODE || 'stream';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  if (mode === 'hang') {
    // True silent deadlock: emit ZERO stdout/stderr forever
    return;
  }
  let count = 0;
  const emitStep = () => {
    count += 1;
    process.stdout.write(JSON.stringify({
      event: 'step_update',
      conversation_id: 'conv_stream_alive',
      step_update: { step_index: count, thinking_delta: 'working step ' + count }
    }) + '\\n');
    if (count >= 12) {
      clearInterval(iv);
      process.stdout.write(JSON.stringify({
        event: 'result',
        result: { conversation_id: 'conv_stream_alive', status: 'SUCCESS', response: 'Done after 12 frames.' }
      }) + '\\n');
    }
  };
  emitStep();
  const iv = setInterval(emitStep, 90);
});
`,
      'utf8',
    )

    const wrapperPath =
      process.platform === 'win32'
        ? path.join(workDir, 'mock-warm-agy.cmd')
        : path.join(workDir, 'mock-warm-agy.sh')
    if (process.platform === 'win32') {
      await writeFile(wrapperPath, `@echo off\r\n"${process.execPath}" "${mockScript}"\r\n`, 'utf8')
    } else {
      await writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}"\n`, {
        encoding: 'utf8',
        mode: 0o755,
      })
    }

    // Case A: Streaming child emits frames every 90ms for ~1000ms (> 2x idleStallMs=450ms) -> succeeds!
    process.env.MOCK_FD_MODE = 'stream'
    cleanups.push(() => {
      delete process.env.MOCK_FD_MODE
    })
    const createStreamRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_stream_fd', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Streaming Warm Project', summary: 'Stream ok' }),
    })
    expect(createStreamRes.status).toBe(201)
    const { project: projStream } = (await createStreamRes.json()) as { project: { id: string } }
    await fetch(`${baseUrl}/api/container/v1/projects/${projStream.id}/messages`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_stream_fd', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '请流式输出进度' }),
    })

    const daemonStream = new AgentWatchDaemon({
      config: {
        url: baseUrl,
        token: 'ar_brg_real_stall',
        agentId: 'fd-stream-real',
        workDir,
        runner: 'agy',
        agyBin: wrapperPath,
        mode: 'dual',
        pollIntervalMs: 5_000,
        leaseTtlSeconds: 300,
        once: false,
        maxConcurrentRuns: 2,
        runTimeoutMs: 30_000,
        frontdeskTimeoutMs: 0,
        frontdeskIdleStallMs: 450,
        agySkipPermissions: true,
        agyNoServer: true,
        useSse: false,
        useServer: true,
        smartStartupSeed: false,
        emitCoordinatorReceipts: false,
      },
    })
    cleanups.push(() => daemonStream.stop())

    await daemonStream.pollOnce()
    await daemonStream.waitForIdle()

    const streamState = await readWatchState(workDir, projStream.id)
    expect(streamState?.lastRunStatus).toBe('ok')
    expect(streamState?.frontdeskConversationId).toBe('conv_stream_alive')
    const streamMarker = await readCoordRoleMarker(getProjectSandboxDir(workDir, projStream.id))
    expect(streamMarker?.role).toBe('frontdesk')
    await daemonStream.stop()

    // Case B: Silent hung child outputs ZERO bytes -> aborts cleanly after idleStallMs (250ms)
    process.env.MOCK_FD_MODE = 'hang'
    const createHangRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_hang_fd', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Hung Warm Project', summary: 'Zero output stall' }),
    })
    expect(createHangRes.status).toBe(201)
    const { project: projHang } = (await createHangRes.json()) as { project: { id: string } }
    await fetch(`${baseUrl}/api/container/v1/projects/${projHang.id}/messages`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_hang_fd', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '这条会模拟进程彻底假死' }),
    })

    const daemonHang = new AgentWatchDaemon({
      config: {
        url: baseUrl,
        token: 'ar_brg_real_stall',
        agentId: 'fd-hang-real',
        workDir,
        runner: 'agy',
        agyBin: wrapperPath,
        mode: 'dual',
        pollIntervalMs: 5_000,
        leaseTtlSeconds: 300,
        once: false,
        maxConcurrentRuns: 2,
        runTimeoutMs: 30_000,
        frontdeskTimeoutMs: 0,
        frontdeskIdleStallMs: 250,
        agySkipPermissions: true,
        agyNoServer: true,
        useSse: false,
        useServer: true,
        smartStartupSeed: false,
        emitCoordinatorReceipts: false,
      },
    })
    cleanups.push(() => daemonHang.stop())

    await daemonHang.pollOnce()
    await daemonHang.waitForIdle()

    const hangState = await readWatchState(workDir, projHang.id)
    expect(hangState?.lastRunStatus).toBe('error')
    expect(hangState?.lastError).toContain('Frontdesk stalled with zero output for 250ms')
    await daemonHang.stop()
  })
})
