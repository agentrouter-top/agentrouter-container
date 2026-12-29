// Wave 11 Track C: Methodology Auto-Enforcement Loop verification
// Covers:
// 1. Managed workspace-pack/AGENTS.md coverage of all 64 native MCP tools, 5-point Plain-Language
//    & Evaluator-Lens Pre-Delivery Self-Check, and zero forbidden jargon/hardcoding leakage.
// 2. AgyWarmFrontdeskPool deterministic capabilityFingerprint tracking + soft native `/compact`
//    refresh (and fail-open behavior when a runner rejects or times out on `/compact`).
// 3. Pure detectChatFirstIntentSignal + buildDynamicChatFirstNudgeLines positive/negative coverage.
// 4. Layer-3 dynamic prompt injection in buildFrontdeskPrompt / buildWatchPrompt / buildWorkerPrompt
//    (soft chat-first nudge on autonomous projects + 1-line native Office/PDF tool preference hint).
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ContainerDefinitionSchema,
  ProjectSchema,
  type Project,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '../src/client.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { BRIDGE_MCP_TOOL_COUNT, TOOL_GROUP_METADATA, createBridgeTools } from '../src/tools.ts'
import {
  buildDynamicChatFirstNudgeLines,
  detectChatFirstIntentSignal,
} from '../src/watch/chat-first-mode.ts'
import {
  buildBinaryOfficeToolHintLine,
  buildFrontdeskPrompt,
  buildWatchPrompt,
  buildWorkerPrompt,
  hasBinaryOfficeOrPdfAttachment,
} from '../src/watch/prompt-builders.ts'
import {
  DEFAULT_FRONTDESK_WARM_TTL_MS,
  type PromptSyncResult,
  type RunnerTurnRequest,
  type StudioStatusFile,
  type WatchConfig,
} from '../src/watch/types.ts'
import {
  AgyWarmFrontdeskPool,
  computeWarmCapabilityFingerprint,
} from '../src/watch/warm-pool.ts'
import {
  CLOUD_WORKSPACE_AGENTS_END_MARKER,
  CLOUD_WORKSPACE_AGENTS_MD_FILENAME,
  CLOUD_WORKSPACE_AGENTS_START_MARKER,
  renderCloudWorkspaceAgentsMd,
} from '../src/watch/workspace-agents-md.ts'
import { DEFAULT_WORKSPACE_PACK_DIR } from '../src/watch/workspace-pack.ts'

const CONTAINER = ContainerDefinitionSchema.parse({
  id: 'methodology-enforce-v1',
  version: '1.0.0',
  name: 'Methodology Enforcement Test Container',
  description: 'Industry-agnostic container for Wave 11C methodology enforcement tests.',
  branding: { title: 'Advisory Partner Workspace', locale: 'zh-CN' },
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

const FORBIDDEN_VERTICAL_PATTERNS: readonly RegExp[] = [
  /南方电网/,
  /南网/,
  /prj_8b829145-6c2/i,
  /云镜/,
  /大瓦特/,
  /Doc Studio/,
  /bid-delivery-v1/,
  /\breserve_only\b/,
  /\bdual_pool_notice\b/,
]

function makeProject(collaborationMode: 'autonomous' | 'chat_first' = 'autonomous'): Project {
  const now = '2026-12-29T05:00:00.000Z'
  return ProjectSchema.parse({
    id: 'prj_method_01',
    containerId: 'methodology-enforce-v1',
    subject: 'usr_customer',
    title: '季度交付方案协同',
    status: 'in_progress',
    workflowMode: 'direct',
    collaborationMode,
    uploadUnlocked: true,
    paymentStatus: 'waived',
    intakeData: {},
    lastEventSeq: 5,
    createdAt: now,
    updatedAt: now,
  })
}

function makeSyncResult(
  sandboxDir = path.join('/tmp', 'ar-methodology-test'),
  downloaded: PromptSyncResult['downloaded'] = [],
): PromptSyncResult {
  return {
    projectId: 'prj_method_01',
    sandboxDir,
    projectMetadataPath: path.join(sandboxDir, 'project.json'),
    vaultProfilePath: null,
    vaultItemsPath: null,
    downloaded,
    skipped: [],
    vaultItemsCount: 0,
    lastEventSeq: 5,
    cloudMode: true,
  }
}

function makeIdleStudioStatus(): StudioStatusFile {
  return {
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
    updatedAt: '2026-12-29T05:00:00.000Z',
  }
}

function makeCustomerTextEvent(
  body: string,
  attachments: Extract<ProjectEvent['payload'], { kind: 'text' }>['attachments'] = [],
  seq = 6,
): ProjectEvent {
  return {
    seq,
    id: `evt_method_${seq}`,
    projectId: 'prj_method_01',
    actor: { role: 'customer', id: 'usr_customer', name: '林总' },
    createdAt: '2026-12-29T05:05:00.000Z',
    payload: {
      kind: 'text',
      body,
      format: 'plain',
      attachments,
    },
  }
}

function makeWarmWatchConfig(workDir: string, agyBin: string): WatchConfig {
  return {
    url: 'http://127.0.0.1:4199',
    token: 'ar_brg_warm_method_test',
    agentId: 'warm-method-agent',
    workDir,
    mode: 'dual',
    workspaceMode: 'cloud_mcp',
    runner: 'agy',
    agyBin,
    agySkipPermissions: true,
    agyNoServer: true,
    frontdeskWarmTtlMs: DEFAULT_FRONTDESK_WARM_TTL_MS,
    pollIntervalMs: 500,
    leaseTtlSeconds: 120,
    runTimeoutMs: 10_000,
    maxConcurrentRuns: 2,
    once: false,
    smartStartupSeed: false,
  }
}

async function createFakeWarmAgyBin(
  workDir: string,
  traceFile: string,
  options?: { compactMode?: 'ok' | 'error' | 'timeout' },
): Promise<string> {
  const compactMode = options?.compactMode ?? 'ok'
  const scriptPath = path.join(workDir, `fake-warm-agy-${compactMode}.mjs`)
  await writeFile(
    scriptPath,
    `
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

const traceFile = ${JSON.stringify(traceFile)};
const compactMode = ${JSON.stringify(compactMode)};
const argv = process.argv.slice(2);
const convFlagIdx = argv.indexOf('--conversation');
const convId = convFlagIdx !== -1 && argv[convFlagIdx + 1] ? argv[convFlagIdx + 1] : 'conv_warm_compact_01';

appendFileSync(traceFile, JSON.stringify({ kind: 'spawn', pid: process.pid, convId, argv }) + '\\n', 'utf8');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  if (!line.trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  const content = parsed?.message?.content ?? '';
  appendFileSync(traceFile, JSON.stringify({ kind: 'input', pid: process.pid, convId, content }) + '\\n', 'utf8');
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId }) + '\\n');

  if (content === '/compact') {
    if (compactMode === 'timeout') {
      return; // intentionally stay silent to test fail-open timeout
    }
    if (compactMode === 'error') {
      process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'ERROR', error: 'unsupported slash command' } }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'compacted' } }) + '\\n');
    return;
  }

  process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'ok:' + process.pid } }) + '\\n');
});
`,
    'utf8',
  )

  const binPath =
    process.platform === 'win32'
      ? path.join(workDir, `fake-agy-${compactMode}.cmd`)
      : path.join(workDir, `fake-agy-${compactMode}.sh`)
  if (process.platform === 'win32') {
    await writeFile(binPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8')
  } else {
    await writeFile(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, {
      mode: 0o755,
    })
  }
  return binPath
}

describe('Wave 11C Methodology Auto-Enforcement Loop', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('lists all 64 native MCP tools & 5-point Plain-Language/Evaluator Self-Check in workspace-pack/AGENTS.md with zero forbidden leakage', async () => {
    const rawAgentsMd = await readFile(
      path.join(DEFAULT_WORKSPACE_PACK_DIR, CLOUD_WORKSPACE_AGENTS_MD_FILENAME),
      'utf8',
    )

    // 1. Dynamically verify every single registered MCP tool (all 64!) is documented in AGENTS.md
    const client = new AgentBridgeClient({
      baseUrl: 'http://127.0.0.1:4199',
      token: 'ar_brg_catalog_check',
      agentId: 'catalog-check',
    })
    const allTools = createBridgeTools({ client, heartbeats: new HeartbeatManager(client), workDir: os.tmpdir(), toolProfile: 'full' })
    expect(allTools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    expect(BRIDGE_MCP_TOOL_COUNT).toBe(72)

    const groupedCount = TOOL_GROUP_METADATA.reduce((sum, g) => sum + g.tools.length, 0)
    expect(groupedCount).toBe(72)

    for (const tool of allTools) {
      expect(rawAgentsMd, `missing native tool in AGENTS.md: ${tool.name}`).toContain(`\`${tool.name}\``)
    }

    // Explicitly check the 9 Wave 8/9 native tools called out in root-cause analysis
    for (const waveTool of [
      'container_office_extract',
      'container_docx_patch',
      'container_doc_build',
      'container_doc_diff',
      'container_facts_ledger',
      'container_vault_search',
      'container_vault_link',
      'container_doc_diagram',
      'container_tool_catalog',
    ]) {
      expect(rawAgentsMd).toContain(waveTool)
    }

    // 2. Proportional 5-point Plain-Language & Evaluator-Lens Pre-Delivery Self-Check + Red-Blue stays abolished
    expect(rawAgentsMd).toContain('5-Point Plain-Language & Evaluator Self-Check')
    expect(rawAgentsMd).toContain('Plain Business Language (说人话)')
    expect(rawAgentsMd).toContain('Source-Traced Facts')
    expect(rawAgentsMd).toContain('[待确认]')
    expect(rawAgentsMd).toContain('Figure/Image-to-Text Alignment')
    expect(rawAgentsMd).toContain('Zero Mechanical Repetition')
    expect(rawAgentsMd).toContain('1-Pass Evaluator-Lens Audit')
    expect(rawAgentsMd).toContain('Skip ceremony on trivial 1-line tweaks')
    expect(rawAgentsMd).toContain('never** run subjective prose Red-Blue debate loops')

    // 3. Zero vertical hardcoding, zero unclosed XML outside backticks, and 100% deterministic render
    for (const forbidden of FORBIDDEN_VERTICAL_PATTERNS) {
      expect(rawAgentsMd).not.toMatch(forbidden)
    }
    const strippedBackticks = rawAgentsMd.replace(/`[^`]+`/g, '')
    expect(strippedBackticks).not.toMatch(/<[a-zA-Z_][a-zA-Z0-9_-]*>/)

    const renderedA = renderCloudWorkspaceAgentsMd({
      projectId: 'prj_method_01',
      projectTitle: '季度交付方案协同',
      container: CONTAINER,
      agentProfile: { recipe: 'methodology-enforce-v1', coordinatorLabel: '首席项目主顾问' },
    })
    const renderedB = renderCloudWorkspaceAgentsMd({
      projectId: 'prj_method_01',
      projectTitle: '季度交付方案协同',
      container: CONTAINER,
      agentProfile: { recipe: 'methodology-enforce-v1', coordinatorLabel: '首席项目主顾问' },
    })
    expect(renderedA).toBe(renderedB)
  })

  it('computes deterministic capabilityFingerprint sensitive to managed AGENTS.md & MCP tool count while ignoring custom operator notes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ar-cap-fp-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const fpMissing = computeWarmCapabilityFingerprint(dir, 64)
    expect(fpMissing).toMatch(/^mcp:64:agents:[0-9a-f]{16}$/)

    const blockV1 = `${CLOUD_WORKSPACE_AGENTS_START_MARKER}\n# Guide v1\n${CLOUD_WORKSPACE_AGENTS_END_MARKER}\n`
    await writeFile(path.join(dir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME), blockV1, 'utf8')
    const fpV1 = computeWarmCapabilityFingerprint(dir, 64)
    expect(fpV1).not.toBe(fpMissing)

    // Adding custom operator notes outside managed markers keeps managed fingerprint stable
    await writeFile(
      path.join(dir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME),
      `${blockV1}\n## Custom Operator Note\nKeep replies crisp.\n`,
      'utf8',
    )
    expect(computeWarmCapabilityFingerprint(dir, 64)).toBe(fpV1)

    // Bumping MCP tool count flips fingerprint
    const fp65 = computeWarmCapabilityFingerprint(dir, 65)
    expect(fp65).not.toBe(fpV1)
    expect(fp65.startsWith('mcp:65:agents:')).toBe(true)

    // Updating managed block flips fingerprint
    const blockV2 = `${CLOUD_WORKSPACE_AGENTS_START_MARKER}\n# Guide v2 with 64 tools\n${CLOUD_WORKSPACE_AGENTS_END_MARKER}\n`
    await writeFile(path.join(dir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME), blockV2, 'utf8')
    const fpV2 = computeWarmCapabilityFingerprint(dir, 64)
    expect(fpV2).not.toBe(fpV1)
  })

  it('runs soft native /compact before rebinding warm frontdesk when managed AGENTS.md or MCP tool count upgrades (and fails open when /compact errors or times out)', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-warm-compact-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))
    const sandboxDir = path.join(workDir, 'sandbox')
    const traceFile = path.join(workDir, 'trace-ok.jsonl')
    await writeFile(traceFile, '', 'utf8')

    // Write initial managed AGENTS.md v1
    await mkdtemp(path.join(workDir, 'pad-'))
    await writeFile(path.join(workDir, 'prompt.md'), 'Turn prompt', 'utf8')
    const agentsPath = path.join(sandboxDir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME)
    await import('node:fs/promises').then((fs) => fs.mkdir(sandboxDir, { recursive: true }))
    await writeFile(
      agentsPath,
      `${CLOUD_WORKSPACE_AGENTS_START_MARKER}\n# Guide v1\n${CLOUD_WORKSPACE_AGENTS_END_MARKER}\n`,
      'utf8',
    )

    const binOk = await createFakeWarmAgyBin(workDir, traceFile, { compactMode: 'ok' })
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = []
    let simulatedToolCount = 63

    const pool = new AgyWarmFrontdeskPool({
      config: makeWarmWatchConfig(workDir, binOk),
      compactTimeoutMs: 2_000,
      capabilityFingerprintResolver: (dir) => computeWarmCapabilityFingerprint(dir, simulatedToolCount),
      onLog: (_level, event, fields) => {
        logs.push({ event, fields })
      },
    })
    cleanups.push(() => pool.closeAllAndWait(1_000))

    const project = makeProject('autonomous')
    const makeReq = (promptText: string, conversationId: string | null): RunnerTurnRequest => ({
      project,
      sandboxDir,
      promptFile: path.join(workDir, 'prompt.md'),
      promptText,
      conversationId,
      reason: 'customer_events',
      lane: 'frontdesk',
      newCustomerEvents: [],
      lastEventSeq: 6,
      signal: new AbortController().signal,
    })

    // Turn 1: fresh spawn
    const r1 = await pool.runTurn(makeReq('Turn 1 hello', null))
    expect(r1.exitCode).toBe(0)
    expect(r1.conversationId).toBe('conv_warm_compact_01')
    expect(pool.hasStaleCapability(project.id)).toBe(false)

    // Turn 2: unchanged fingerprint -> reuses SAME warm PID, zero /compact!
    const r2 = await pool.runTurn(makeReq('Turn 2 follow-up', r1.conversationId))
    expect(r2.exitCode).toBe(0)
    expect(r2.responseText).toBe(r1.responseText)

    // Upgrade managed AGENTS.md + MCP tool count (63 -> 64)
    await writeFile(
      agentsPath,
      `${CLOUD_WORKSPACE_AGENTS_START_MARKER}\n# Guide v2 (64 tools + 5-point self-audit)\n${CLOUD_WORKSPACE_AGENTS_END_MARKER}\n`,
      'utf8',
    )
    simulatedToolCount = 64
    expect(pool.hasStaleCapability(project.id)).toBe(true)

    // Turn 3: sends native /compact to PID #1, then rebinds PID #2 with preserved conversationId!
    const r3 = await pool.runTurn(makeReq('Turn 3 after upgrade', r2.conversationId))
    expect(r3.exitCode).toBe(0)
    expect(r3.conversationId).toBe('conv_warm_compact_01')
    expect(r3.responseText).not.toBe(r1.responseText) // new PID cleanly bound refreshed tools & AGENTS.md
    expect(pool.hasStaleCapability(project.id)).toBe(false)

    const traceRows = (await readFile(traceFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { kind: string; pid: number; convId: string; content?: string; argv?: string[] })
    const spawns = traceRows.filter((r) => r.kind === 'spawn')
    expect(spawns).toHaveLength(2)
    expect(spawns[1]!.argv).toContain('--conversation')
    expect(spawns[1]!.argv).toContain('conv_warm_compact_01')

    const pid1Inputs = traceRows.filter((r) => r.kind === 'input' && r.pid === spawns[0]!.pid).map((r) => r.content)
    expect(pid1Inputs).toEqual(['Turn 1 hello', 'Turn 2 follow-up', '/compact'])

    const pid2Inputs = traceRows.filter((r) => r.kind === 'input' && r.pid === spawns[1]!.pid).map((r) => r.content)
    expect(pid2Inputs).toEqual(['Turn 3 after upgrade'])

    const refreshLog = logs.find((l) => l.event === 'frontdesk_warm_capability_compact_refresh')
    expect(refreshLog).toBeDefined()
    expect(refreshLog!.fields.compactSucceeded).toBe(true)
    expect(refreshLog!.fields.conversationId).toBe('conv_warm_compact_01')

    // Fail-open check: when runner rejects /compact with ERROR, Turn still succeeds on refreshed process!
    const traceErr = path.join(workDir, 'trace-err.jsonl')
    await writeFile(traceErr, '', 'utf8')
    const binErr = await createFakeWarmAgyBin(workDir, traceErr, { compactMode: 'error' })
    const errLogs: Array<{ event: string; fields: Record<string, unknown> }> = []
    let errToolCount = 63
    const errPool = new AgyWarmFrontdeskPool({
      config: makeWarmWatchConfig(workDir, binErr),
      compactTimeoutMs: 500,
      capabilityFingerprintResolver: (dir) => computeWarmCapabilityFingerprint(dir, errToolCount),
      onLog: (_level, event, fields) => errLogs.push({ event, fields }),
    })
    cleanups.push(() => errPool.closeAllAndWait(1_000))

    const e1 = await errPool.runTurn(makeReq('Err runner turn 1', null))
    expect(e1.exitCode).toBe(0)
    errToolCount = 64
    const e2 = await errPool.runTurn(makeReq('Err runner turn 2', e1.conversationId))
    expect(e2.exitCode).toBe(0)
    expect(e2.responseText).not.toBe(e1.responseText)
    const errRefreshLog = errLogs.find((l) => l.event === 'frontdesk_warm_capability_compact_refresh')
    expect(errRefreshLog?.fields.compactSucceeded).toBe(false)

    // Fail-open timeout check: silent /compact times out cleanly without failing customer turn
    const traceTimeout = path.join(workDir, 'trace-timeout.jsonl')
    await writeFile(traceTimeout, '', 'utf8')
    const binTimeout = await createFakeWarmAgyBin(workDir, traceTimeout, { compactMode: 'timeout' })
    let timeoutToolCount = 63
    const timeoutPool = new AgyWarmFrontdeskPool({
      config: makeWarmWatchConfig(workDir, binTimeout),
      compactTimeoutMs: 120,
      capabilityFingerprintResolver: (dir) => computeWarmCapabilityFingerprint(dir, timeoutToolCount),
    })
    cleanups.push(() => timeoutPool.closeAllAndWait(1_000))

    const t1 = await timeoutPool.runTurn(makeReq('Timeout runner turn 1', null))
    expect(t1.exitCode).toBe(0)
    timeoutToolCount = 64
    const t2 = await timeoutPool.runTurn(makeReq('Timeout runner turn 2', t1.conversationId))
    expect(t2.exitCode).toBe(0)
    expect(t2.responseText).not.toBe(t1.responseText)
  })

  it('detects explicit chat-first alignment signals accurately with zero false positives on direct edits or overrides', () => {
    const positives = [
      '先跟我聊一下整体框架吧',
      '你先出3个方案给我选',
      '先别出成品，咱们逐步跟我聊清楚',
      '别急着出成品，先对齐一下边界',
      '给几个方案选一下再开始写',
      '先定方向，先别改文件',
      "Let's chat first and give me 3 options before drafting",
    ]
    for (const msg of positives) {
      const sig = detectChatFirstIntentSignal([msg])
      expect(sig.detected, `expected positive for: ${msg}`).toBe(true)
      expect(sig.matchedPhrases.length).toBeGreaterThan(0)
      expect(sig.triggerExcerpt).toBeTruthy()
    }

    const negatives = [
      '把第三章人员配置改成 18 人',
      '进度怎么样了？',
      '直接出成品吧，按上次确认的写',
      '不用先聊了，直接开始执行',
      '别聊了，直接生成最终版 Word',
      '跳过对齐，直接出 PPT',
      '按方案2把第二章润色一下',
      '/swarm 启用专家团并行分析',
    ]
    for (const msg of negatives) {
      const sig = detectChatFirstIntentSignal([msg])
      expect(sig.detected, `expected negative for: ${msg}`).toBe(false)
      expect(sig.matchedPhrases).toEqual([])
    }

    // Ignores non-customer ProjectEvents
    const agentEvent: ProjectEvent = {
      seq: 7,
      id: 'evt_agent_01',
      projectId: 'prj_method_01',
      actor: { role: 'agent', id: 'chief_01', name: '主顾问' },
      createdAt: '2026-12-29T05:06:00.000Z',
      payload: { kind: 'text', body: '我先出3个方案给您选', format: 'markdown', attachments: [] },
    }
    expect(detectChatFirstIntentSignal([agentEvent]).detected).toBe(false)

    // Never duplicates when formal chat_first mode is already active
    const signal = detectChatFirstIntentSignal(['先跟我聊，出3个方案给我选'])
    expect(buildDynamicChatFirstNudgeLines(signal, makeProject('autonomous')).length).toBeGreaterThan(0)
    expect(buildDynamicChatFirstNudgeLines(signal, makeProject('chat_first'))).toEqual([])
  })

  it('injects Layer-3 soft chat-first nudge & 1-line native Office/PDF tool hint dynamically without mutating project mode or bloating plain turns', () => {
    const autonomousProject = makeProject('autonomous')
    const chatFirstProject = makeProject('chat_first')
    const syncResult = makeSyncResult()

    // 1. Autonomous project + customer asks to chat first + attaches a .docx -> BOTH Layer-3 hints fire!
    const intentAndDocxEvent = makeCustomerTextEvent(
      '先跟我聊，出3个方案给我选，先别出成品',
      [
        {
          fileId: 'fil_docx_01',
          filename: '技术方案原稿.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          bytes: 88_000,
          kind: 'file',
        },
      ],
    )

    const frontdeskPrompt = buildFrontdeskPrompt({
      container: CONTAINER,
      project: autonomousProject,
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [intentAndDocxEvent],
      conversationId: 'conv_warm_01',
      priorHandledSeq: 5,
      studioStatus: makeIdleStudioStatus(),
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(frontdeskPrompt).toContain('## Soft Alignment Nudge (Customer Requested Discussion First)')
    expect(frontdeskPrompt).toContain('2–3 concrete directional options')
    expect(frontdeskPrompt).toContain('container_office_extract')
    expect(frontdeskPrompt).toContain('container_docx_patch')
    expect(frontdeskPrompt).toContain('container_doc_build')
    expect(frontdeskPrompt).toContain('container_doc_diff')
    expect(frontdeskPrompt).toContain('container_facts_ledger')
    // Strictly non-coercive: server project.collaborationMode stays untouched!
    expect(autonomousProject.collaborationMode).toBe('autonomous')

    const watchPrompt = buildWatchPrompt({
      container: CONTAINER,
      project: autonomousProject,
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [intentAndDocxEvent],
      conversationId: 'conv_warm_01',
      priorHandledSeq: 5,
      customInstructions: null,
    })
    expect(watchPrompt).toContain('## Soft Alignment Nudge (Customer Requested Discussion First)')
    expect(watchPrompt).toContain('container_office_extract')

    // 2. Formal chat_first project does NOT duplicate the soft nudge
    const formalChatFirstPrompt = buildFrontdeskPrompt({
      container: CONTAINER,
      project: chatFirstProject,
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerTextEvent('先跟我聊，出3个方案给我选')],
      conversationId: 'conv_warm_01',
      priorHandledSeq: 5,
      studioStatus: makeIdleStudioStatus(),
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(formalChatFirstPrompt).toContain('Hard Dialogue-Only Guard')
    expect(formalChatFirstPrompt).not.toContain('## Soft Alignment Nudge')

    // 3. Routine plain-text turn adds ZERO extra nudge / binary-tool bloat
    const plainTurnPrompt = buildFrontdeskPrompt({
      container: CONTAINER,
      project: autonomousProject,
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerTextEvent('把第三章总人数改成 18 人')],
      conversationId: 'conv_warm_01',
      priorHandledSeq: 5,
      studioStatus: makeIdleStudioStatus(),
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(plainTurnPrompt).not.toContain('## Soft Alignment Nudge')
    expect(plainTurnPrompt).not.toContain('Native Document Tools')

    // 4. Worker prompt & helper detect newly downloaded binary Office/PDF files (ignoring plain .md)
    const mdOnlySync = makeSyncResult(syncResult.sandboxDir, [
      {
        fileId: 'fil_md_1',
        area: 'inputs',
        remotePath: 'notes.md',
        localPath: path.join(syncResult.sandboxDir, 'inputs', 'notes.md'),
        sha256: 'a'.repeat(64),
        bytes: 512,
      },
    ])
    expect(hasBinaryOfficeOrPdfAttachment([], mdOnlySync)).toBe(false)
    expect(buildBinaryOfficeToolHintLine([], mdOnlySync)).toBeNull()

    const pdfSync = makeSyncResult(syncResult.sandboxDir, [
      {
        fileId: 'fil_pdf_1',
        area: 'inputs',
        remotePath: '招标文件.pdf',
        localPath: path.join(syncResult.sandboxDir, 'inputs', '招标文件.pdf'),
        sha256: 'b'.repeat(64),
        bytes: 420_000,
      },
    ])
    expect(hasBinaryOfficeOrPdfAttachment([], pdfSync)).toBe(true)
    const workerPrompt = buildWorkerPrompt({
      container: CONTAINER,
      project: autonomousProject,
      sandboxDir: pdfSync.sandboxDir,
      syncResult: pdfSync,
      dispatch: {
        taskType: 'custom',
        summary: '解析招标文件并整理评分表',
        requestedAt: '2026-12-29T05:10:00.000Z',
      },
      studioNotes: '',
      conversationId: null,
      customInstructions: null,
    })
    expect(workerPrompt).toContain('container_office_extract')
    expect(workerPrompt).toContain('container_facts_ledger')
  })
})
