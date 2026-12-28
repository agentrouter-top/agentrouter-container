import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectSchema, type Project } from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from '../src/client.ts'
import type { HeartbeatManager } from '../src/heartbeat.ts'
import { createBridgeTools } from '../src/tools.ts'
import {
  DEFAULT_FAST_WORKER_AGY_EFFORT,
  DEFAULT_FAST_WORKER_AGY_MODEL,
  DEFAULT_FRONTDESK_AGY_MODEL,
  DEFAULT_WORKER_AGY_MODEL,
  DEFAULT_WORKSPACE_PACK_DIR,
  buildRunnerCommand,
  isForbiddenFastTierModel,
  normalizeDispatchModelTier,
  parseStudioDispatchContent,
  renderCloudWorkspaceAgentsMd,
  resolveFastWorkerEffort,
  resolveFastWorkerModel,
  resolveLaneEffort,
  resolveLaneModel,
  resolveWatchLaneEffort,
  resolveWatchLaneModel,
  type RunnerTurnRequest,
  type StudioDispatchRequest,
  type StudioDispatchTaskType,
  type WatchConfig,
} from '../src/watch.ts'

function makeProject(): Project {
  const now = '2026-12-28T10:00:00.000Z'
  return ProjectSchema.parse({
    id: 'prj_model_tier_01',
    containerId: 'advisory-ops-v1',
    subject: 'sub_owner_01',
    title: 'Tier Routing Verification',
    status: 'in_progress',
    workflowMode: 'direct',
    uploadUnlocked: true,
    paymentStatus: 'waived',
    intakeData: {},
    lastEventSeq: 3,
    createdAt: now,
    updatedAt: now,
  })
}

function makeConfig(overrides: Partial<WatchConfig> = {}): WatchConfig {
  return {
    url: 'http://127.0.0.1:8787',
    token: 'ar_brg_tier_test',
    agentId: 'watch-tier-test',
    workDir: os.tmpdir(),
    runner: 'agy',
    mode: 'dual',
    frontdeskModel: DEFAULT_FRONTDESK_AGY_MODEL,
    workerModel: DEFAULT_WORKER_AGY_MODEL,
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

function makeDispatch(overrides: Partial<StudioDispatchRequest> = {}): StudioDispatchRequest {
  return {
    dispatchId: 'dsp_tier_1',
    taskType: 'analyze',
    specialistRole: 'analyst',
    summary: 'Inspect uploaded workbook structure',
    requestedAt: '2026-12-28T10:00:00.000Z',
    source: 'coordinator',
    ...overrides,
  }
}

function makeTurnReq(overrides: Partial<RunnerTurnRequest> = {}): RunnerTurnRequest {
  return {
    project: makeProject(),
    sandboxDir: '/tmp/sb-tier',
    promptFile: '/tmp/sb-tier/.ar-worker-prompt.md',
    promptText: 'Execute worker task cleanly.',
    conversationId: null,
    reason: 'studio_dispatch',
    lane: 'worker',
    dispatch: makeDispatch(),
    newCustomerEvents: [],
    lastEventSeq: 3,
    signal: new AbortController().signal,
    ...overrides,
  }
}

describe('Agent-Driven Fast/Heavy Model Tier Routing', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    delete process.env.AR_WATCH_FAST_MODEL
    delete process.env.AR_WATCH_FAST_EFFORT
    delete process.env.AR_WATCH_FRONTDESK_MODEL
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('routes worker to fast Gemini tier ONLY when the Agent passes dispatch.modelTier="fast" (never guesses from taskType/role/phase)', () => {
    const cfg = makeConfig({ workerModel: 'gemini-4-neon-xhigh', effort: 'xhigh' })

    // 1. Agent explicitly chooses fast tier -> routes to default fast Gemini model, no --effort crash on display name
    const fastReq = makeTurnReq({ dispatch: makeDispatch({ modelTier: 'fast' }) })
    expect(resolveLaneModel(cfg, fastReq)).toBe(DEFAULT_FAST_WORKER_AGY_MODEL)
    expect(resolveLaneEffort(cfg, fastReq)).toBeUndefined()
    const fastCmd = buildRunnerCommand(cfg, fastReq)
    expect(fastCmd.args[fastCmd.args.indexOf('--model') + 1]).toBe(DEFAULT_FAST_WORKER_AGY_MODEL)
    expect(fastCmd.args).not.toContain('--effort')
    expect(fastCmd.env.AR_STUDIO_MODEL_TIER).toBe('fast')

    // 2. Agent explicitly chooses heavy tier -> preserves heavy worker model verbatim
    const heavyReq = makeTurnReq({ dispatch: makeDispatch({ modelTier: 'heavy' }) })
    expect(resolveLaneModel(cfg, heavyReq)).toBe('gemini-4-neon-xhigh')
    expect(buildRunnerCommand(cfg, heavyReq).env.AR_STUDIO_MODEL_TIER).toBe('heavy')

    // 3. Omitted modelTier -> 100% backward-compatible heavy default across ALL taskTypes, roles & wavePhases (ZERO Watch guessing!)
    const allTaskTypes: StudioDispatchTaskType[] = [
      'analyze',
      'draft',
      'revise',
      'propose_vault',
      'assemble',
      'custom',
    ]
    for (const taskType of allTaskTypes) {
      const req = makeTurnReq({
        dispatch: makeDispatch({
          taskType,
          specialistRole: 'parser',
          wavePhase: 'qa',
          modelTier: undefined,
        }),
      })
      expect(resolveLaneModel(cfg, req), `taskType=${taskType}`).toBe('gemini-4-neon-xhigh')
    }
  })

  it('respects explicit req.model and req.effort precedence over dispatch.modelTier="fast"', () => {
    process.env.AR_WATCH_FAST_MODEL = 'gemini-helium'
    const cfg = makeConfig({ workerModel: 'gemini-4-neon', effort: 'high' })

    // Explicit req.model ALWAYS wins even when Agent passed modelTier="fast"
    const reqWithExplicitModel = makeTurnReq({
      model: 'gemini-4-neon',
      dispatch: makeDispatch({ modelTier: 'fast' }),
    })
    expect(resolveLaneModel(cfg, reqWithExplicitModel)).toBe('gemini-4-neon')
    expect(resolveLaneEffort(cfg, reqWithExplicitModel)).toBe('high')

    // Explicit req.effort ALWAYS wins when canPassAgyEffortFlag allows it
    const reqWithExplicitEffort = makeTurnReq({
      effort: 'high',
      dispatch: makeDispatch({ modelTier: 'fast' }),
    })
    expect(resolveLaneModel(cfg, reqWithExplicitEffort)).toBe('gemini-helium')
    expect(resolveLaneEffort(cfg, reqWithExplicitEffort)).toBe('high')
  })

  it('supports AR_WATCH_FAST_MODEL & AR_WATCH_FAST_EFFORT env overrides, monotonic effort step-down, kill-switch, and strict ZERO Claude guard', () => {
    const cfg = makeConfig({ workerModel: 'gemini-4-neon', effort: 'high' })
    const fastReq = makeTurnReq({ dispatch: makeDispatch({ modelTier: 'fast' }) })

    // Canonical base slug override unlocks lighter --effort (default medium, or AR_WATCH_FAST_EFFORT=low)
    expect(resolveWatchLaneModel(cfg, fastReq, { AR_WATCH_FAST_MODEL: 'gemini-helium' })).toBe(
      'gemini-helium',
    )
    expect(resolveWatchLaneEffort(cfg, fastReq, { AR_WATCH_FAST_MODEL: 'gemini-helium' })).toBe(
      DEFAULT_FAST_WORKER_AGY_EFFORT,
    )
    expect(
      resolveWatchLaneEffort(cfg, fastReq, {
        AR_WATCH_FAST_MODEL: 'gemini-helium',
        AR_WATCH_FAST_EFFORT: 'low',
      }),
    ).toBe('low')

    // Monotonic guard: never step low/none UP to medium
    expect(resolveFastWorkerEffort('low', {})).toBe('low')
    expect(resolveFastWorkerEffort('none', {})).toBe('none')
    expect(resolveFastWorkerEffort('xhigh', {})).toBe('medium')

    // Kill-switch values preserve heavy worker model & heavy effort
    for (const offValue of ['off', 'disabled', 'none', 'inherit']) {
      expect(resolveWatchLaneModel(cfg, fastReq, { AR_WATCH_FAST_MODEL: offValue }), offValue).toBe(
        'gemini-4-neon',
      )
      expect(resolveWatchLaneEffort(cfg, fastReq, { AR_WATCH_FAST_MODEL: offValue }), offValue).toBe(
        'high',
      )
    }

    // Strict ZERO Claude fallback: reject any Claude/Anthropic/Sonnet/Haiku/Opus model in AR_WATCH_FAST_MODEL
    for (const forbidden of [
      'claude-3-5-haiku',
      'Claude Sonnet 5.5 (High)',
      'anthropic/claude-opus-4.5',
      'sonnet-4.5',
      'opus4.5',
      'haiku',
    ]) {
      expect(isForbiddenFastTierModel(forbidden), forbidden).toBe(true)
      expect(resolveFastWorkerModel({ runner: 'agy' }, { AR_WATCH_FAST_MODEL: forbidden })).toBe(
        DEFAULT_FAST_WORKER_AGY_MODEL,
      )
      expect(resolveFastWorkerModel({ runner: 'custom' }, { AR_WATCH_FAST_MODEL: forbidden })).toBeUndefined()
    }
    for (const allowed of ['Gemini Helium (High)', 'gemini-helium', 'gemini-2.5-flash', 'gemini-3-flash-lite']) {
      expect(isForbiddenFastTierModel(allowed), allowed).toBe(false)
    }
  })

  it('preserves Frontdesk model policy (incl. AR_WATCH_FRONTDESK_MODEL) and avoids leaking agy models to non-agy runners', () => {
    const fdReq = makeTurnReq({
      lane: 'frontdesk',
      dispatch: makeDispatch({ modelTier: 'fast' }),
    })
    const agyNoFd = makeConfig({ frontdeskModel: undefined })
    expect(resolveWatchLaneModel(agyNoFd, fdReq, {})).toBe(DEFAULT_FRONTDESK_AGY_MODEL)
    expect(
      resolveWatchLaneModel(agyNoFd, fdReq, { AR_WATCH_FRONTDESK_MODEL: 'Gemini Helium (High)' }),
    ).toBe('Gemini Helium (High)')

    // Non-agy runner keeps heavy model when AR_WATCH_FAST_MODEL is unset (never leaks agy display names)
    const codexCfg = makeConfig({ runner: 'codex', workerModel: 'gpt-5.4', frontdeskModel: undefined })
    const fastWorkerReq = makeTurnReq({ dispatch: makeDispatch({ modelTier: 'fast' }) })
    expect(resolveWatchLaneModel(codexCfg, fastWorkerReq, {})).toBe('gpt-5.4')
    expect(resolveWatchLaneModel(codexCfg, fastWorkerReq, { AR_WATCH_FAST_MODEL: 'gpt-5-mini' })).toBe(
      'gpt-5-mini',
    )
  })

  it('round-trips optional modelTier end-to-end across container_dispatch_specialist, parseStudioDispatchContent, and buildRunnerCommand', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-tier-tool-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const tools = createBridgeTools({
      client: {} as AgentBridgeClient,
      heartbeats: {} as HeartbeatManager,
      workDir,
    })
    const dispatchTool = tools.find((t) => t.name === 'container_dispatch_specialist')!
    expect(dispatchTool).toBeDefined()

    // 1. Agent dispatches fast-tier mechanical worker
    const fastRes = (await dispatchTool.execute({
      projectId: 'prj_model_tier_01',
      specialistRole: 'parser',
      taskType: 'analyze',
      targetScope: 'working/scan.md',
      summary: 'Parse workbook headers and diff cell changes',
      modelTier: 'fast',
    })) as { queued: boolean; dispatchFile: string; modelTier?: string }

    expect(fastRes.queued).toBe(true)
    expect(fastRes.modelTier).toBe('fast')
    const parsedFast = parseStudioDispatchContent(await readFile(fastRes.dispatchFile, 'utf8'))
    expect(parsedFast?.modelTier).toBe('fast')

    const cfg = makeConfig({ workerModel: 'gemini-4-neon-xhigh' })
    const cmdFast = buildRunnerCommand(cfg, makeTurnReq({ dispatch: parsedFast }))
    expect(cmdFast.args[cmdFast.args.indexOf('--model') + 1]).toBe(DEFAULT_FAST_WORKER_AGY_MODEL)
    expect(cmdFast.env.AR_STUDIO_MODEL_TIER).toBe('fast')

    // 2. Agent omits modelTier -> backward-compatible payload & heavy worker preserved
    const defaultRes = (await dispatchTool.execute({
      projectId: 'prj_model_tier_01',
      specialistRole: 'drafter',
      taskType: 'draft',
      targetScope: 'working/ch1.md',
      summary: 'Draft architecture and trade-off analysis',
    })) as { queued: boolean; dispatchFile: string; modelTier?: string }

    expect(defaultRes.queued).toBe(true)
    expect('modelTier' in defaultRes).toBe(false)
    const rawDefault = await readFile(defaultRes.dispatchFile, 'utf8')
    expect(rawDefault).not.toContain('modelTier')
    const parsedDefault = parseStudioDispatchContent(rawDefault)
    expect(parsedDefault?.modelTier).toBeUndefined()

    const cmdDefault = buildRunnerCommand(cfg, makeTurnReq({ dispatch: parsedDefault }))
    expect(cmdDefault.args[cmdDefault.args.indexOf('--model') + 1]).toBe('gemini-4-neon-xhigh')
    expect(cmdDefault.env.AR_STUDIO_MODEL_TIER).toBe('')

    // 3. Malformed modelTier in dispatch JSON degrades safely to undefined
    expect(normalizeDispatchModelTier('FAST')).toBe('fast')
    expect(normalizeDispatchModelTier('heavy')).toBe('heavy')
    expect(normalizeDispatchModelTier('turbo')).toBeUndefined()
    const parsedInvalid = parseStudioDispatchContent(
      JSON.stringify({ taskType: 'custom', summary: 'x', modelTier: 'turbo' }),
    )
    expect(parsedInvalid?.modelTier).toBeUndefined()
  })

  it('encodes Agent-driven model-tiering guidance in plain workspace-pack AGENTS.md & skills while preserving line budgets and KV-cache invariants', async () => {
    const renderedAgents = renderCloudWorkspaceAgentsMd({
      projectId: 'prj_model_tier_01',
      projectTitle: 'Tier Routing Verification',
    })
    expect(renderedAgents).toContain("Default to 'inherit'")
    expect(renderedAgents).toContain('Model: "flash"')
    expect(renderedAgents).toContain('"flash_lite"')
    expect(renderedAgents).toContain('modelTier: "fast"')
    expect(renderedAgents).not.toContain('reserve_only')
    expect(renderedAgents).not.toContain('dual_pool_notice')

    for (const skillName of ['intake-triage', 'design-before-drafting'] as const) {
      const text = await readFile(
        path.join(DEFAULT_WORKSPACE_PACK_DIR, 'skills', skillName, 'SKILL.md'),
        'utf8',
      )
      const lines = text.trimEnd().split(/\r?\n/).length
      expect(lines, skillName).toBeGreaterThanOrEqual(25)
      expect(lines, skillName).toBeLessThanOrEqual(44)
      expect(text, skillName).toContain('Model: "flash"')
      expect(text, skillName).toContain('modelTier: "fast"')
    }
  })
})
