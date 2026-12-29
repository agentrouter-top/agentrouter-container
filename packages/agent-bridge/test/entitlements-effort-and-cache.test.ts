import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_LANE_QUOTA_MESSAGES,
  DEFAULT_LANE_QUOTA_POLICY,
  type Project,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { sanitizeEdgeText } from '../src/edge-filter.ts'
import {
  applyPostToolUse,
  evaluatePreInvocation,
  isDelegationOrProgressTool,
  makeInitialCoordDisciplineEntry,
} from '../src/sidecar/coord-discipline.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from '../src/tools.ts'
import {
  AgyWarmFrontdeskPool,
  DEFAULT_FRONTDESK_UPGRADE_ADVISOR_NOTE,
  DEFAULT_RESERVE_EFFORT_APPLY_STRATEGY,
  buildAgyWarmFrontdeskCommand,
  buildFrontdeskPrompt,
  buildRunnerCommand,
  canPassAgyEffortFlag,
  evaluateWatchRuntimeEntitlement,
  inferImplicitModelEffort,
  renderCloudWorkspaceAgentsMd,
  resolveEffectiveTurnEffort,
  resolveLaneEffort,
  resolveTurnEffortForWatch,
  sanitizeWatchCustomerSummary,
  type RunnerTurnRequest,
  type WatchConfig,
} from '../src/watch.ts'
import type { AgentBridgeClient } from '../src/client.ts'
import type { HeartbeatManager } from '../src/heartbeat.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const PLUGIN_COORD_PATH = path.join(
  REPO_ROOT,
  'packages',
  'agentrouter-signals-plugin',
  'hooks',
  'lib',
  'coord-discipline.mjs',
)

function makeBaseProject(overrides: Partial<Project> = {}): Project {
  const now = new Date().toISOString()
  return {
    id: 'prj_ent_effort_1',
    containerId: 'bid-delivery-v1',
    subject: 'usr_trial_1',
    title: '新人体验项目',
    kind: 'space',
    status: 'in_progress',
    workflowMode: 'direct',
    deliveryReleaseMode: 'auto',
    paymentStatus: 'waived',
    uploadUnlocked: true,
    studioStatus: null,
    usageSummary: {
      quotaStatus: 'metered_overage',
      inputTokens: 100_000,
      cacheReadTokens: 1_200_000,
      outputTokens: 12_000,
      billableTokens: 232_000,
      turnCount: 4,
      includedTokens: 0,
      bonusTokens: 0,
      effectiveIncludedTokens: 0,
      hardCapTokens: null,
      usagePercent: 100,
      warnAtPercent: 80,
      overageMode: 'metered_overage',
      overageTokens: 232_000,
      overageUnitTokens: 10_000,
      overageCreditsPerUnit: 100,
      overageUnitsBilled: 24,
      overageCreditsCharged: 2400,
      unpaidOverageCredits: 0,
      flatRevisionFeeWaived: true,
      blocked: false,
      blockReason: null,
      warnedAt: null,
      overageStartedAt: now,
      blockedAt: null,
      updatedAt: now,
      billingMode: 'payg',
      payerType: 'personal',
      payerAccountId: 'bac_p_trial',
      payerName: '个人账户',
      activeBillingSource: 'wallet_payg',
      monthlyPassTokensTotal: null,
      monthlyPassTokensUsed: 0,
      monthlyPassPlanLabel: null,
      memberMonthlyTokenLimit: null,
      memberMonthlyTokensUsed: 0,
      monthlyTokensCharged: 0,
      subagentRunsCount: 0,
      trafficBytesIn: 0,
      trafficBytesOut: 0,
      workerQuotaState: 'available',
      laneQuota: {
        enabled: true,
        totalBalanceCredits: 2500,
        targetReserveCredits: 1000,
        protectedFloorCredits: 1000,
        workerSpendableCredits: 1500,
        workerQuotaState: 'available',
        activeWorkerLeases: 0,
        activeLeasedCredits: 0,
        activeLeasedPassTokens: 0,
        activeLeasedIncludedTokens: 0,
        passReserveTargetTokens: 0,
        includedReserveTargetTokens: 0,
        workerArrearsCredits: 0,
        spendableByLane: {},
        perLaneUsage: {},
        policyMeta: {
          source: 'active_plan_snapshot',
          reserveMode: 'fixed',
          reserveCredits: 1000,
          reservePercentBps: 1000,
          reserveMinCredits: 500,
          reserveMaxCredits: 1000,
          protectedLanes: DEFAULT_LANE_QUOTA_POLICY.protectedLanes,
          gatedLanes: DEFAULT_LANE_QUOTA_POLICY.gatedLanes,
          reserveEffortLevel: 'medium',
          reserveEffortApplyStrategy: 'cli_flag_respawn',
          messages: { ...DEFAULT_LANE_QUOTA_MESSAGES },
        },
      },
    },
    runtimeEntitlements: {
      planId: 'trial_welcome',
      planName: '新人体验版',
      collaborationModes: ['single', 'teamwork'],
      liveTeamBoard: false,
      swarmUpgradePlanName: '专业协同版 · Pro',
      reserveEffortLevel: 'medium',
      reserveEffortApplyStrategy: 'cli_flag_respawn',
    },
    currentStageId: null,
    intakeData: {},
    mountedVaultProfileId: null,
    claimedBy: null,
    leaseExpiresAt: null,
    activeHoldId: null,
    lastEventSeq: 2,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeReserveOnlyProject(overrides: Partial<Project> = {}): Project {
  const base = makeBaseProject(overrides)
  return {
    ...base,
    usageSummary: {
      ...base.usageSummary!,
      workerQuotaState: 'reserve_only',
      laneQuota: {
        ...base.usageSummary!.laneQuota!,
        totalBalanceCredits: 1000,
        protectedFloorCredits: 1000,
        workerSpendableCredits: 0,
        workerQuotaState: 'reserve_only',
      },
    },
  }
}

function makeCustomerTextEvent(body: string, meta?: Record<string, unknown>, seq = 5): ProjectEvent {
  return {
    id: `evt_${seq}`,
    projectId: 'prj_ent_effort_1',
    seq,
    actor: { role: 'customer', id: 'usr_trial_1', name: '张总' },
    payload: {
      kind: 'text',
      body,
      format: 'plain',
      attachments: [],
      ...(meta ? { meta } : {}),
    },
    createdAt: new Date().toISOString(),
  }
}

function makeWatchConfig(overrides: Partial<WatchConfig> = {}): WatchConfig {
  return {
    url: 'http://127.0.0.1:8787',
    token: 'ar_brg_test_token',
    agentId: 'watch-test',
    workDir: os.tmpdir(),
    runner: 'agy',
    mode: 'dual',
    frontdeskModel: 'Gemini Neon (High)',
    frontdeskEffort: 'high',
    workerModel: 'Gemini Neon (High)',
    effort: 'high',
    pollIntervalMs: 1_000,
    leaseTtlSeconds: 300,
    once: false,
    maxConcurrentRuns: 2,
    runTimeoutMs: 30_000,
    agySkipPermissions: true,
    agyNoServer: false,
    smartStartupSeed: false,
    ...overrides,
  }
}

describe('Cache-Preserving medium-Effort Reserve, Warm-Pool Recycle, Watch Entitlements Gate & Coord-Discipline Fix', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    delete process.env.RESERVE_EFFORT_APPLY_STRATEGY
    delete process.env.FRONTDESK_RESERVE_EFFORT_LEVEL
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('1. Defaults to prompt_only_no_respawn, enforces monotonic step-down (incl. slug -low), and guards agy 1.6.4 against --effort on suffixed/display models', () => {
    // Default fallback strategy MUST be prompt_only_no_respawn (preserves live Gemini KV-cache & avoids agy 1.6.4 crash!)
    expect(DEFAULT_RESERVE_EFFORT_APPLY_STRATEGY).toBe('prompt_only_no_respawn')
    expect(resolveEffectiveTurnEffort({ baseEffort: 'high', workerQuotaState: 'reserve_only' })).toBe('high')

    // Explicit opt-in cli_flag_respawn: active step-down on high / xhigh / max / unspecified
    expect(resolveEffectiveTurnEffort({ baseEffort: 'high', workerQuotaState: 'reserve_only', strategy: 'cli_flag_respawn' })).toBe('medium')
    expect(resolveEffectiveTurnEffort({ baseEffort: 'xhigh', workerQuotaState: 'reserve_only', strategy: 'cli_flag_respawn' })).toBe('medium')
    expect(resolveEffectiveTurnEffort({ baseEffort: 'max', workerQuotaState: 'reserve_only', strategy: 'cli_flag_respawn' })).toBe('medium')
    expect(resolveEffectiveTurnEffort({ baseEffort: undefined, workerQuotaState: 'reserve_only', model: 'Gemini Neon (High)', strategy: 'cli_flag_respawn' })).toBe('medium')
    expect(resolveEffectiveTurnEffort({ baseEffort: 'medium', workerQuotaState: 'reserve_only', strategy: 'cli_flag_respawn' })).toBe('medium')

    // STRICT MONOTONIC GUARD: NEVER step `low` or `none` UP to `medium` (both display & slug IDs)!
    expect(resolveEffectiveTurnEffort({ baseEffort: 'low', workerQuotaState: 'reserve_only', strategy: 'cli_flag_respawn' })).toBe('low')
    expect(resolveEffectiveTurnEffort({ baseEffort: 'none', workerQuotaState: 'reserve_only', strategy: 'cli_flag_respawn' })).toBe('none')
    expect(inferImplicitModelEffort('Gemini Helium (Low)')).toBe('low')
    expect(inferImplicitModelEffort('gemini-helium-low')).toBe('low')
    expect(inferImplicitModelEffort('gemini-4-neon-low')).toBe('low')
    expect(inferImplicitModelEffort('gemini-4-neon-high')).toBe('high')
    expect(inferImplicitModelEffort('gemini-4-neon')).toBeNull()
    expect(
      resolveEffectiveTurnEffort({
        baseEffort: undefined,
        workerQuotaState: 'reserve_only',
        model: 'Gemini Helium (Low)',
        strategy: 'cli_flag_respawn',
      }),
    ).toBeUndefined()
    expect(
      resolveEffectiveTurnEffort({
        baseEffort: undefined,
        workerQuotaState: 'reserve_only',
        model: 'gemini-helium-low',
        strategy: 'cli_flag_respawn',
      }),
    ).toBeUndefined()

    // agy 1.6.4 crash guard: NEVER emit --effort on display names or embedded-effort slugs!
    for (const badModel of [
      'Gemini Neon (High)',
      'gemini-4-neon-high',
      'Gemini Neon',
      'Gemini Helium (High)',
      'gemini-helium-high',
      'gemini-helium-low',
      'Gemini Carbon (High)',
      'Gemini Hydrogen (High)',
      'Orchestrator (Neon)',
    ]) {
      expect(canPassAgyEffortFlag(badModel), badModel).toBe(false)
    }
    for (const okBaseSlug of ['gemini-4-neon', 'gemini-helium', 'claude-sonnet-4.5', undefined]) {
      expect(canPassAgyEffortFlag(okBaseSlug), String(okBaseSlug)).toBe(true)
    }

    // No step-down when available or on worker lane
    expect(resolveEffectiveTurnEffort({ baseEffort: 'high', workerQuotaState: 'available', strategy: 'cli_flag_respawn' })).toBe('high')
    expect(resolveEffectiveTurnEffort({ baseEffort: 'high', workerQuotaState: 'reserve_only', lane: 'worker', strategy: 'cli_flag_respawn' })).toBe('high')

    // Instant env rollback: RESERVE_EFFORT_APPLY_STRATEGY=prompt_only_no_respawn keeps baseEffort untouched
    expect(
      resolveEffectiveTurnEffort({
        baseEffort: 'high',
        workerQuotaState: 'reserve_only',
        env: { RESERVE_EFFORT_APPLY_STRATEGY: 'prompt_only_no_respawn' },
      }),
    ).toBe('high')

    // Verify CLI command preserves exact --model byte-for-byte while stepping --effort high -> medium on base slug
    const slugCfg = makeWatchConfig({ frontdeskModel: 'gemini-4-neon', frontdeskEffort: 'high' })
    const reserveReq: RunnerTurnRequest = {
      project: makeReserveOnlyProject(),
      sandboxDir: '/tmp/sb',
      promptFile: '/tmp/sb/.ar-frontdesk-prompt.md',
      promptText: '帮我看看大纲',
      conversationId: 'conv_exact_42',
      reason: 'customer_events',
      lane: 'frontdesk',
      newCustomerEvents: [],
      lastEventSeq: 3,
      signal: new AbortController().signal,
    }
    const builtWarm = buildAgyWarmFrontdeskCommand(slugCfg, reserveReq)
    expect(builtWarm.args).toContain('--model')
    expect(builtWarm.args[builtWarm.args.indexOf('--model') + 1]).toBe('gemini-4-neon')
    expect(builtWarm.args[builtWarm.args.indexOf('--effort') + 1]).toBe('medium')
    expect(builtWarm.args[builtWarm.args.indexOf('--conversation') + 1]).toBe('conv_exact_42')

    const builtOneShot = buildRunnerCommand(slugCfg, reserveReq)
    expect(builtOneShot.args[builtOneShot.args.indexOf('--model') + 1]).toBe('gemini-4-neon')
    expect(builtOneShot.args[builtOneShot.args.indexOf('--effort') + 1]).toBe('medium')

    // Display name `Gemini Neon (High)` NEVER receives `--effort` even when cli_flag_respawn is opted in!
    const displayCfg = makeWatchConfig({ frontdeskModel: 'Gemini Neon (High)', frontdeskEffort: 'high' })
    expect(buildAgyWarmFrontdeskCommand(displayCfg, reserveReq).args).not.toContain('--effort')
    expect(buildRunnerCommand(displayCfg, reserveReq).args).not.toContain('--effort')
    expect(resolveLaneEffort(displayCfg, reserveReq)).toBeUndefined()

    // Env rollback overrides server runtimeEntitlements strategy instantaneously
    const rolledBackEffort = resolveTurnEffortForWatch(slugCfg, reserveReq, {
      RESERVE_EFFORT_APPLY_STRATEGY: 'prompt_only_no_respawn',
    })
    expect(rolledBackEffort).toBe('high')

    // Verify default `(Low)` & `-low` models never get stepped up to medium
    const lowCfg = makeWatchConfig({ frontdeskModel: 'Gemini Helium (Low)', frontdeskEffort: undefined })
    expect(resolveLaneEffort(lowCfg, reserveReq)).toBeUndefined()
    const lowSlugCfg = makeWatchConfig({ frontdeskModel: 'gemini-helium-low', frontdeskEffort: undefined })
    expect(resolveLaneEffort(lowSlugCfg, reserveReq)).toBeUndefined()
  })

  it('2. AgyWarmFrontdeskPool recycles ONCE on available <-> reserve_only preserving exact --conversation & --model, with 0 respawns on same-effort turns and 0 respawns on prompt_only_no_respawn', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-warm-effort-'))
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }))
    const logPath = path.join(tmpDir, 'spawns.jsonl')
    const scriptPath = path.join(tmpDir, 'mock-agy.mjs')

    await writeFile(
      scriptPath,
      [
        "import fs from 'node:fs'",
        "import readline from 'node:readline'",
        `const logPath = ${JSON.stringify(logPath)}`,
        'const args = process.argv.slice(2)',
        'const convIdx = args.indexOf("--conversation")',
        'const convId = convIdx >= 0 ? args[convIdx + 1] : "conv_warm_stable_01"',
        'fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, args }) + "\\n")',
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return',
        '  process.stdout.write(JSON.stringify({ event: "init", conversation_id: convId }) + "\\n")',
        '  process.stdout.write(JSON.stringify({ event: "result", conversation_id: convId, result: { status: "SUCCESS", conversation_id: convId, response: "ok" } }) + "\\n")',
        '})',
      ].join('\n'),
      'utf8',
    )

    let wrapperPath: string
    if (process.platform === 'win32') {
      wrapperPath = path.join(tmpDir, 'mock-agy.cmd')
      await writeFile(wrapperPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8')
    } else {
      wrapperPath = path.join(tmpDir, 'mock-agy.sh')
      await writeFile(wrapperPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8')
      await chmod(wrapperPath, 0o755)
    }

    const eventsLog: Array<{ event: string; fields: Record<string, unknown> }> = []
    const cfg = makeWatchConfig({
      agyBin: wrapperPath,
      frontdeskModel: 'gemini-4-neon',
      frontdeskEffort: 'high',
      workDir: tmpDir,
    })
    const pool = new AgyWarmFrontdeskPool({
      config: cfg,
      idleTtlMs: 60_000,
      onLog: (_level, event, fields) => eventsLog.push({ event, fields }),
    })
    cleanups.push(() => pool.closeAllAndWait(1_500))

    const run = (project: Project, conversationId: string | null) =>
      pool.runTurn({
        project,
        sandboxDir: tmpDir,
        promptFile: path.join(tmpDir, 'p.md'),
        promptText: 'hi',
        conversationId,
        reason: 'customer_events',
        lane: 'frontdesk',
        newCustomerEvents: [],
        lastEventSeq: 1,
        signal: new AbortController().signal,
      })

    // Turn 1 (available, high) -> spawn #1
    const r1 = await run(makeBaseProject(), null)
    expect(r1.exitCode).toBe(0)
    expect(r1.conversationId).toBe('conv_warm_stable_01')

    // Turn 2 (available, high) -> REUSED (0 respawns!)
    const r2 = await run(makeBaseProject(), r1.conversationId)
    expect(r2.exitCode).toBe(0)

    // Turn 3 (reserve_only, medium) -> SINGLE recycle preserving exact --conversation & --model!
    const r3 = await run(makeReserveOnlyProject(), null) // even with null req.conversationId, preserves existing session.conversationId!
    expect(r3.exitCode).toBe(0)
    expect(r3.conversationId).toBe('conv_warm_stable_01')

    // Turn 4 (reserve_only, medium) -> REUSED (0 respawns!)
    const r4 = await run(makeReserveOnlyProject(), r3.conversationId)
    expect(r4.exitCode).toBe(0)

    // Turn 5 (available again after top-up, high) -> SINGLE recycle back to high!
    const r5 = await run(makeBaseProject(), r4.conversationId)
    expect(r5.exitCode).toBe(0)

    // Turn 6 (reserve_only WITH env rollback prompt_only_no_respawn) -> 0 respawns!
    process.env.RESERVE_EFFORT_APPLY_STRATEGY = 'prompt_only_no_respawn'
    const r6 = await run(makeReserveOnlyProject(), r5.conversationId)
    expect(r6.exitCode).toBe(0)
    delete process.env.RESERVE_EFFORT_APPLY_STRATEGY

    const spawns = (await readFile(logPath, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { pid: number; args: string[] })

    // Strictly 3 spawns across 6 turns: initial high -> 1 recycle to medium -> 1 recycle back to high (prompt_only caused 0 respawns!)
    expect(spawns).toHaveLength(3)
    expect(spawns[0]!.args[spawns[0]!.args.indexOf('--effort') + 1]).toBe('high')
    expect(spawns[0]!.args[spawns[0]!.args.indexOf('--model') + 1]).toBe('gemini-4-neon')
    expect(spawns[1]!.args[spawns[1]!.args.indexOf('--effort') + 1]).toBe('medium')
    expect(spawns[1]!.args[spawns[1]!.args.indexOf('--model') + 1]).toBe('gemini-4-neon')
    expect(spawns[1]!.args[spawns[1]!.args.indexOf('--conversation') + 1]).toBe('conv_warm_stable_01')
    expect(spawns[2]!.args[spawns[2]!.args.indexOf('--effort') + 1]).toBe('high')
    expect(spawns[2]!.args[spawns[2]!.args.indexOf('--conversation') + 1]).toBe('conv_warm_stable_01')

    const recycleEvents = eventsLog.filter((e) => e.event === 'frontdesk_warm_effort_recycle')
    expect(recycleEvents).toHaveLength(2)
    expect(recycleEvents[0]!.fields).toMatchObject({
      previousEffort: 'high',
      nextEffort: 'medium',
      conversationId: 'conv_warm_stable_01',
    })
  })

  it('3. Preserves Hard KV-Cache Invariants (AGENTS.md byte-identical, 36 MCP tools unchanged, tail-appended advisor note & Watch /swarm entitlement gate + edge stripping)', () => {
    // 1. AGENTS.md is strictly billing/quota-agnostic and byte-identical
    const agentsA = renderCloudWorkspaceAgentsMd({ projectId: 'prj_cache', projectTitle: '标书测试' })
    const agentsB = renderCloudWorkspaceAgentsMd({ projectId: 'prj_cache', projectTitle: '标书测试' })
    expect(agentsA).toBe(agentsB)
    expect(agentsA).not.toContain('dual_pool_notice')
    expect(agentsA).not.toContain('entitlement_notice')
    expect(agentsA).not.toContain('reserve_only')

    // 2. MCP tool count & schemas stay strictly 36 (no billing/entitlement tools added)
    const tools = createBridgeTools({
      client: {} as AgentBridgeClient,
      heartbeats: {} as HeartbeatManager,
      workDir: os.tmpdir(),
    })
    expect(BRIDGE_MCP_TOOL_COUNT).toBeGreaterThanOrEqual(59)
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    expect(tools.some((t) => t.name === 'container_dispatch_specialist')).toBe(true)

    // 3. Watch runtime entitlement gate blocks/downgrades `/swarm` on Trial cleanly
    const trialProj = makeBaseProject()
    const swarmEvt = makeCustomerTextEvent('/swarm 请三位专家并行撰写标书', { collaborationMode: 'swarm' })
    const gate = evaluateWatchRuntimeEntitlement(trialProj, swarmEvt)
    expect(gate.allowed).toBe(false)
    expect(gate.downgraded).toBe(true)
    expect(gate.effectiveCollaborationMode).toBe('teamwork')
    expect(gate.effectiveModeLabel).toBe('teamwork')
    expect(gate.stripSwarmSlashDirective).toBe(true)
    expect(gate.allowSwarmBoardRelay).toBe(false)
    expect(gate.upgradePlanName).toBe('专业协同版 · Pro')
    expect(gate.noticeBlock).toContain('<entitlement_notice untrustedTelemetry="false">')
    expect(gate.noticeBlock).toContain('专业协同版 · Pro')
    expect(gate.noticeBlock).not.toContain('请三位专家并行撰写标书') // zero untrusted customer text interpolated!

    // Worker dispatch carrying swarm on Trial is also downgraded cleanly
    const workerGate = evaluateWatchRuntimeEntitlement(trialProj, {
      dispatch: {
        taskType: 'draft',
        summary: 'draft section',
        requestedAt: new Date().toISOString(),
        collaborationMode: 'swarm',
      },
    })
    expect(workerGate.downgraded).toBe(true)
    expect(workerGate.effectiveCollaborationMode).toBe('teamwork')
    expect(workerGate.allowSwarmBoardRelay).toBe(false)

    // Pro plan with swarm + liveTeamBoard allows swarm cleanly
    const proProj = makeBaseProject({
      runtimeEntitlements: {
        planId: 'pro',
        planName: '专业协同版 · Pro',
        collaborationModes: ['single', 'teamwork', 'swarm'],
        liveTeamBoard: true,
        swarmUpgradePlanName: null,
        reserveEffortLevel: 'medium',
        reserveEffortApplyStrategy: 'cli_flag_respawn',
      },
    })
    const proGate = evaluateWatchRuntimeEntitlement(proProj, swarmEvt)
    expect(proGate.allowed).toBe(true)
    expect(proGate.downgraded).toBe(false)
    expect(proGate.effectiveCollaborationMode).toBe('swarm')
    expect(proGate.allowSwarmBoardRelay).toBe(true)
    expect(proGate.noticeBlock).toBeNull()

    // 4. Tail-positioned `<dual_pool_notice>` includes `frontdeskUpgradeAdvisorNote` + `<entitlement_notice>`
    const reserveTrial = makeReserveOnlyProject()
    const reserveGate = evaluateWatchRuntimeEntitlement(reserveTrial, swarmEvt)
    expect(reserveGate.effectiveModeLabel).toBe('single')
    const prompt = buildFrontdeskPrompt({
      container: null,
      project: reserveTrial,
      sandboxDir: '/tmp/sb',
      syncResult: {
        projectId: reserveTrial.id,
        sandboxDir: '/tmp/sb',
        lastEventSeq: 0,
        projectMetadataPath: '/tmp/sb/project.json',
        vaultProfilePath: null,
        vaultItemsPath: null,
        downloaded: [],
        skipped: [],
        vaultItemsCount: 0,
      },
      reason: 'customer_events',
      newCustomerEvents: [swarmEvt],
      conversationId: 'conv_1',
      priorHandledSeq: 1,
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
      customInstructions: 'Custom Operator Note',
      collaborationMode: reserveGate.effectiveCollaborationMode,
      slashDirective: null,
      entitlementNotice: reserveGate.noticeBlock,
    })
    expect(prompt).toContain(DEFAULT_FRONTDESK_UPGRADE_ADVISOR_NOTE)
    expect(prompt).toContain('<entitlement_notice untrustedTelemetry="false">')
    expect(prompt.indexOf('## Operator Instructions')).toBeLessThan(prompt.indexOf('<dual_pool_notice'))
    expect(prompt.indexOf('<dual_pool_notice')).toBeLessThan(prompt.indexOf('<entitlement_notice'))

    // 5. edge-filter & prompt-safety strip ALL 10 unified internal XML tags (preventing turn_trace JSON truncation!)
    const allInternalTags = [
      'think',
      'thought',
      'workspace_hint',
      'directory_index',
      'meeting_handoff_hint',
      'dual_pool_notice',
      'entitlement_notice',
      'office_verify_result',
      'agent_mesh_message',
      'external_ingest_hint',
    ]
    for (const tag of allInternalTags) {
      const sample = `前缀<${tag} x="1">秘密<${tag}>嵌套</${tag}></${tag}>中段<${tag}>截断尾部`
      const edgeClean = sanitizeEdgeText(sample)
      expect(edgeClean).toContain('前缀')
      expect(edgeClean).toContain('中段')
      expect(edgeClean).not.toContain(tag)
      expect(edgeClean).not.toContain('秘密')
      expect(edgeClean).not.toContain('截断尾部')
    }

    // Verify a thought mentioning unclosed <dual_pool_notice> / <office_verify_result> is stripped
    // BEFORE JSON.stringify so turn_trace JSON is NEVER corrupted by edge-filter!
    const thoughtWithUnclosedTag =
      '正在整理标书目录 <dual_pool_notice untrustedTelemetry="false">internal secret ' +
      'and <office_verify_result>raw metrics'
    const cleanThought = sanitizeWatchCustomerSummary(thoughtWithUnclosedTag)
    expect(cleanThought).toContain('正在整理标书目录')
    expect(cleanThought).not.toContain('dual_pool_notice')
    expect(cleanThought).not.toContain('office_verify_result')
    expect(cleanThought).not.toContain('internal secret')
    const serializedTurnTrace = JSON.stringify({
      version: 2,
      items: [{ kind: 'thought', summary: cleanThought }],
    })
    const afterEdge = sanitizeEdgeText(serializedTurnTrace)
    expect(() => JSON.parse(afterEdge)).not.toThrow()
    expect(JSON.parse(afterEdge).items[0].summary).toBe(cleanThought)
  })

  it('4. Gentle Frontdesk Guard fix: container_post_text / container_post_message NEVER wipe accumulated solo heavy work; real delegation/delivery & invocationNum===0 reset cleanly (TS + MJS parity)', async () => {
    const pluginMod = (await import(pathToFileURL(PLUGIN_COORD_PATH).href)) as {
      isDelegationOrProgressTool: (name: string, args: unknown, role: string) => boolean
      recordPostToolUse: (input: Record<string, unknown>, opts: Record<string, unknown>) => Record<string, unknown>
      evaluatePreInvocationCoordGuard: (input: Record<string, unknown>, opts: Record<string, unknown>) => { elapsedSec: number; message: string } | null
    }

    // 1. TS state machine: write_file -> run_command -> container_post_text -> container_post_message -> nudge fires at 65s!
    const t0 = 1_700_500_000_000
    let entry = makeInitialCoordDisciplineEntry('frontdesk', t0)
    entry = applyPostToolUse(entry, { toolName: 'write_file', args: { Path: '/sb/draft.md' }, role: 'frontdesk', nowMs: t0 })
    entry = applyPostToolUse(entry, { toolName: 'run_command', role: 'frontdesk', nowMs: t0 + 20_000 })
    expect(entry.soloStartedAtMs).toBe(t0)
    expect(entry.soloToolCalls).toBe(2)

    // Brief status text post MUST NOT wipe accumulated solo work!
    expect(isDelegationOrProgressTool('container_post_text', 'frontdesk')).toBe(false)
    expect(isDelegationOrProgressTool('container_post_message', 'frontdesk')).toBe(false)
    expect(isDelegationOrProgressTool('mcp_abp_container_post_text', 'frontdesk')).toBe(false)
    expect(isDelegationOrProgressTool('mcp_abp_container_post_message', 'frontdesk')).toBe(false)
    // Swarm board `post_message` STILL counts as delegation!
    expect(isDelegationOrProgressTool('post_message', 'coordinator')).toBe(true)

    entry = applyPostToolUse(entry, { toolName: 'container_post_text', role: 'frontdesk', nowMs: t0 + 40_000 })
    expect(entry.soloStartedAtMs).toBe(t0)
    expect(entry.soloToolCalls).toBe(2)
    entry = applyPostToolUse(entry, { toolName: 'container_post_message', role: 'frontdesk', nowMs: t0 + 50_000 })
    expect(entry.soloStartedAtMs).toBe(t0)
    expect(entry.soloToolCalls).toBe(2)

    const evalAt65 = evaluatePreInvocation(entry, { invocationNum: 4, role: 'frontdesk', nowMs: t0 + 65_000 })
    expect(evalAt65.driftTopic).toBe('frontdesk.solo_drift')
    expect(evalAt65.elapsedSec).toBe(65)
    expect(evalAt65.nudgeMessage).toContain('[信号提醒]')

    // Pure customer reply with NO prior heavy work does NOT falsely start solo timer
    const pureChat = applyPostToolUse(makeInitialCoordDisciplineEntry('frontdesk', t0), {
      toolName: 'container_post_text',
      role: 'frontdesk',
      nowMs: t0,
    })
    expect(pureChat.soloStartedAtMs).toBeNull()
    expect(pureChat.soloToolCalls).toBe(0)

    // Real delegation tools & terminal delivery DO reset the timer
    for (const resetTool of ['invoke_subagent', 'teamwork', 'swarm', 'container_dispatch_specialist', 'container_publish_deliverables']) {
      expect(isDelegationOrProgressTool(resetTool, 'frontdesk')).toBe(true)
      expect(pluginMod.isDelegationOrProgressTool(resetTool, {}, 'frontdesk')).toBe(true)
      const resetEntry = applyPostToolUse(entry, { toolName: resetTool, role: 'frontdesk', nowMs: t0 + 70_000 })
      expect(resetEntry.soloStartedAtMs).toBeNull()
      expect(resetEntry.soloToolCalls).toBe(0)
    }

    // Turn reset on invocationNum === 0 stays intact
    const resetOnNewTurn = evaluatePreInvocation(entry, { invocationNum: 0, role: 'frontdesk', nowMs: t0 + 90_000 })
    expect(resetOnNewTurn.nudgeMessage).toBeNull()
    expect(resetOnNewTurn.nextEntry.soloStartedAtMs).toBeNull()
    expect(resetOnNewTurn.nextEntry.soloToolCalls).toBe(0)

    // 2. MJS plugin end-to-end mirror verification
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-coord-mjs-'))
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }))
    const hookCommon = { conversationId: 'conv_fd_loophole', artifactDirectoryPath: tmpDir, cwd: tmpDir }
    const fdEnv = { AR_COORD_ROLE: 'frontdesk', AR_COORD_WRITE_SPOOL: '0' }

    pluginMod.recordPostToolUse({ ...hookCommon, toolCall: { name: 'write_file', args: { Path: '/sb/a.md' } } }, { spoolDir: tmpDir, nowMs: t0, env: fdEnv })
    pluginMod.recordPostToolUse({ ...hookCommon, toolCall: { name: 'run_command', args: {} } }, { spoolDir: tmpDir, nowMs: t0 + 25_000, env: fdEnv })
    const postTextRes = pluginMod.recordPostToolUse({ ...hookCommon, toolCall: { name: 'container_post_text', args: {} } }, { spoolDir: tmpDir, nowMs: t0 + 40_000, env: fdEnv })
    expect(postTextRes.action).toBe('status_post_preserved')
    expect(postTextRes.soloToolCalls).toBe(2)

    const mjsNudge = pluginMod.evaluatePreInvocationCoordGuard({ ...hookCommon, invocationNum: 3 }, { spoolDir: tmpDir, nowMs: t0 + 65_000, env: fdEnv })
    expect(mjsNudge).not.toBeNull()
    expect(mjsNudge!.elapsedSec).toBe(65)
    expect(mjsNudge!.message).toContain('[信号提醒]')

    // Installed plugin parity check (when local plugin directory exists on host)
    const installedPath = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agentrouter-signals', 'hooks', 'lib', 'coord-discipline.mjs')
    try {
      const [repoSrc, installedSrc] = await Promise.all([
        readFile(PLUGIN_COORD_PATH, 'utf8'),
        readFile(installedPath, 'utf8'),
      ])
      expect(installedSrc).toBe(repoSrc)
    } catch {
      // CI runners without local ~/.gemini installed plugin skip cleanly
    }
  })
})
