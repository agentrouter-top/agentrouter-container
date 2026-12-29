import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FINANCE_COPILOT_RECIPE_V1,
  MINIPROGRAM_DEVOPS_RECIPE_V1,
  type ContainerDefinition,
  type Project,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import type { WatchDaemonContext } from './daemon-context.ts'
import { executeFrontdeskOrSingleTurn } from './frontdesk-turn-runtime.ts'
import {
  buildInstantGreetingReply,
  canTryInstantFirstTurnGreeting,
  hasCustomerIntakeAnswers,
} from './greeting-fastpath.ts'
import { ImSenderContextTracker } from './im-context.ts'
import { analyzeCustomerBatchSlashIsolation } from './slash-isolation.ts'
import { readWatchState } from './state.ts'
import type { ProjectWatchState } from './types.ts'

const tempDirs: string[] = []
const savedEnv = process.env.AR_WATCH_DISABLE_INSTANT_GREETING

afterEach(async () => {
  if (savedEnv === undefined) delete process.env.AR_WATCH_DISABLE_INSTANT_GREETING
  else process.env.AR_WATCH_DISABLE_INSTANT_GREETING = savedEnv
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'prj_r2_xgf5',
    containerId: 'miniprogram-devops-v1',
    subject: 'usr_cust_1',
    title: '新研发项目',
    status: 'claimed',
    workflowMode: 'direct',
    collaborationMode: 'autonomous',
    uploadUnlocked: true,
    paymentStatus: 'unpaid',
    handoffSummarySeq: 0,
    handoffSummary: null,
    intakeData: {
      entry: 'devops_new_project',
      recipeFamily: 'miniprogram_devops',
      starterFileId: 'fil_starter_1',
      starterFilePath: 'deliverables/ops-decision.json',
      starterFilename: 'ops-decision.json',
    },
    studioStatus: { state: 'idle', taskType: null, summary: null },
    createdAt: '2026-12-29T10:50:00Z',
    updatedAt: '2026-12-29T10:50:00Z',
    ...overrides,
  } as unknown as Project
}

function makeCustomerEvent(body: string, seq = 50): ProjectEvent {
  return {
    id: `evt_${seq}`,
    projectId: 'prj_r2_xgf5',
    seq,
    createdAt: '2026-12-29T10:53:33Z',
    actor: { role: 'customer', id: 'usr_cust_1', name: '客户' },
    payload: { kind: 'text', body, format: 'plain', attachments: [] },
  } as unknown as ProjectEvent
}

function makeWatchState(overrides: Partial<ProjectWatchState> = {}): ProjectWatchState {
  return {
    projectId: 'prj_r2_xgf5',
    lastHandledSeq: 49,
    conversationId: null,
    frontdeskConversationId: null,
    initialized: true,
    turnCount: 0,
    lastRunAt: null,
    lastRunStatus: null,
    lastError: null,
    lastIndexedFilesSignature: null,
    ...overrides,
  } as unknown as ProjectWatchState
}

async function createRuntimeHarness(opts: {
  project?: Project
  container?: ContainerDefinition | null
  projectFiles?: Array<{ id: string; area: string; path: string; sha256: string; bytes: number }>
  externalRefs?: unknown[]
  postEventImpl?: (...args: unknown[]) => Promise<unknown>
  leaseFencedOut?: () => boolean
}) {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-instant-greeting-'))
  tempDirs.push(workDir)
  const sandboxDir = path.join(workDir, 'prj_r2_xgf5')
  const project = opts.project ?? makeProject()
  const logs: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
  const postedEvents: Array<{ projectId: string; input: Record<string, unknown> }> = []
  const runnerCalls: unknown[] = []
  const handoffCalls: string[] = []
  const studioStatusCalls: unknown[] = []

  const ctx = {
    mode: 'dual',
    workspaceMode: 'cloud_mcp',
    executorId: 'exec_test_1',
    emitCoordinatorReceipts: true,
    secretsToRedact: [],
    config: {
      runner: 'custom',
      workDir,
      leaseTtlSeconds: 90,
      runTimeoutMs: 30_000,
      frontdeskTimeoutMs: 0,
      frontdeskIdleStallMs: 300_000,
      strictIsolation: false,
    },
    customRunnerExecutor: async (req: unknown) => {
      runnerCalls.push(req)
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 12, timedOut: false, conversationId: "conv_llm_1" }
    },
    rt: {
      containerCache: opts.container === undefined ? MINIPROGRAM_DEVOPS_RECIPE_V1 : opts.container,
      agentProfileCache: null,
      effectiveFrontdeskModel: 'gemini-4-neon-high',
      effectiveWorkerModel: undefined,
      effectiveIsolationProfileId: undefined,
      stopping: false,
      draining: false,
    },
    client: {
      baseUrl: '',
      postEvent: opts.postEventImpl
        ? vi.fn(opts.postEventImpl)
        : vi.fn(async (projectId: string, input: Record<string, unknown>) => {
            postedEvents.push({ projectId, input })
            return { event: { seq: 51, id: 'evt_51' }, deduplicated: false }
          }),
      getProjectSpaces: vi.fn(async () => ({
        projectFiles: opts.projectFiles ?? [
          { id: 'fil_1', area: 'working', path: 'README.md', sha256: 'a', bytes: 100 },
          { id: 'fil_2', area: 'deliverables', path: 'ops-decision.json', sha256: 'b', bytes: 100 },
        ],
        sharedStudio: [],
        sharedCustomer: [],
        externalRefs: opts.externalRefs ?? [],
        directoryIndex: null,
      })),
      getHandoffContext: vi.fn(async (pid: string) => {
        handoffCalls.push(pid)
        return null
      }),
      updateStudioStatus: vi.fn(async (pid: string, body: unknown) => {
        studioStatusCalls.push({ pid, body })
      }),
      getAssetLock: vi.fn(async () => null),
    },
    leaseManager: {
      claimProjectLease: vi.fn(async () => ({
        project,
        leaseTtlSeconds: 90,
        leaseExpiresAt: new Date(Date.now() + 90_000).toISOString(),
        leaseEpoch: 1,
      })),
      startLeaseRenewal: vi.fn(),
      isLeaseFencedOut: vi.fn(() => (opts.leaseFencedOut ? opts.leaseFencedOut() : false)),
      getLeaseEpoch: vi.fn(() => 1),
      getHeldLease: vi.fn(() => undefined),
      releaseProjectLease: vi.fn(async () => {}),
    },
    heartbeats: { stop: vi.fn() },
    warmFrontdeskPool: { closeProject: vi.fn() },
    baseRetryMs: 1000,
    knownProjects: new Map<string, Project>([[project.id, project]]),
    heldLeaseProjectIds: new Set<string>(),
    frontdeskActiveRuns: new Set<string>(),
    stateMutexes: new Map<string, Promise<void>>(),
    teamRuntimeStates: new Map(),
    activeTurnControllers: new Map(),
    activeSwarmRelays: new Map(),
    frontdeskRetryState: new Map(),
    dirtyUsageProjects: new Map(),
    pendingUsageMutexes: new Map(),
    loadedPendingUsageProjects: new Set<string>(),
    activeTurnBudgets: new Map(),
    handledLowRatingIds: new Set<string>(),
    imContextTracker: new ImSenderContextTracker(),
    getEffectiveCliStreamProfile: () => ({ maxPayloadBytesPerTurn: 65_536 }),
    getSandboxOptions: () => ({}),
    getEffectiveRunner: () => "custom",
    getEffectiveAgentId: () => "agent-1",
    resolveProjectSandboxDir: () => sandboxDir,
    clearAffinityWakeup: vi.fn(),
    getProjectActiveWorkerCount: () => 0,
    enqueueHandoffSummaryUpdate: vi.fn(),
    log: (level: string, event: string, fields?: Record<string, unknown>) => {
      logs.push({ level, event, fields })
    },
  } as unknown as WatchDaemonContext

  return { workDir, sandboxDir, project, ctx, logs, postedEvents, runnerCalls, handoffCalls, studioStatusCalls }
}

describe('R2-XGF-5 zero-LLM instant first-turn greeting', () => {
  it('distinguishes starter bootstrap metadata from customer-filled intakeData', () => {
    expect(hasCustomerIntakeAnswers({})).toBe(false)
    expect(
      hasCustomerIntakeAnswers({
        entry: 'devops_new_project',
        recipeFamily: 'miniprogram_devops',
        starterFileId: 'fil_1',
        starterFilePath: 'deliverables/ops-decision.json',
        starterFilename: 'ops-decision.json',
      }),
    ).toBe(false)
    expect(hasCustomerIntakeAnswers({ entry: 'devops_new_project', targetApp: '预约小程序' })).toBe(true)
    expect(hasCustomerIntakeAnswers({ tags: ['小程序'] })).toBe(true)
    expect(hasCustomerIntakeAnswers({ budget: 5000 })).toBe(true)
  })

  it('builds dynamic zero-jargon replies across containers and locales without free-tier claims', () => {
    const mpReply = buildInstantGreetingReply({
      container: MINIPROGRAM_DEVOPS_RECIPE_V1,
      newCustomerEvents: [makeCustomerEvent('你好')],
    })
    expect(mpReply).toContain('小工坊')
    expect(mpReply).not.toMatch(/免费|¥0|0元|fileId|working\/|deliverables\/|MCP|JSON/i)

    const finReply = buildInstantGreetingReply({
      container: FINANCE_COPILOT_RECIPE_V1,
      newCustomerEvents: [makeCustomerEvent('你好')],
    })
    expect(finReply).toContain('企业财务对账空间')
    expect(finReply).toContain('银行流水')
    expect(finReply).not.toContain('小工坊')

    const enReply = buildInstantGreetingReply({
      container: null,
      newCustomerEvents: [makeCustomerEvent('hello!')],
    })
    expect(enReply).toMatch(/^Hello!/)
    expect(enReply).not.toMatch(/\bfree\b/i)

    const safeReply = buildInstantGreetingReply({
      container: {
        ...MINIPROGRAM_DEVOPS_RECIPE_V1,
        branding: { ...MINIPROGRAM_DEVOPS_RECIPE_V1.branding, subtitle: '内测期免费 ¥0 体验' },
      },
      newCustomerEvents: [makeCustomerEvent('你好')],
    })
    expect(safeReply).not.toMatch(/免费|¥0/)
  })

  it('answers brand-new Turn 1 "你好" with 0 LLM calls and preserves clean state for Turn 2', async () => {
    const h = await createRuntimeHarness({})
    await executeFrontdeskOrSingleTurn(
      h.ctx,
      {
        project: h.project,
        state: makeWatchState(),
        reason: 'customer_events',
        newCustomerEvents: [makeCustomerEvent('你好', 50)],
        targetSeq: 50,
      },
      async () => {},
    )

    expect(h.runnerCalls).toHaveLength(0)
    expect(h.handoffCalls).toHaveLength(0)
    expect(h.studioStatusCalls).toHaveLength(0)
    expect(h.postedEvents).toHaveLength(1)
    expect(h.postedEvents[0]!.input.idempotencyKey).toBe('fast_greeting_prj_r2_xgf5_50')
    expect((h.postedEvents[0]!.input.payload as { meta?: { kind?: string }; body: string }).meta?.kind).toBe(
      'instant_greeting_fastpath',
    )
    expect((h.postedEvents[0]!.input.payload as { body: string }).body).toContain('小工坊')
    expect(h.logs.some((l) => l.event === 'instant_greeting_replied')).toBe(true)

    const persisted = await readWatchState(h.workDir, h.project.id)
    expect(persisted).not.toBeNull()
    expect(persisted!.lastHandledSeq).toBe(50)
    expect(persisted!.turnCount).toBe(1)
    expect(persisted!.conversationId).toBeNull()
    expect(persisted!.frontdeskConversationId).toBeNull()
    expect(persisted!.lastIndexedFilesSignature ?? null).toBeNull()

    const turn2Eligible = canTryInstantFirstTurnGreeting({
      lane: 'frontdesk',
      currentConversationId: persisted!.frontdeskConversationId,
      turnCount: persisted!.turnCount,
      compactSeedPromptText: null,
      slashBatch: analyzeCustomerBatchSlashIsolation([makeCustomerEvent('你好', 52)]),
      effectiveSlashDirective: null,
      claimedProject: h.project,
      activeWorkerCount: 0,
      hasPostEvent: true,
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerEvent('你好', 52)],
      preTurnReplies: [],
      preTurnMeshItems: [],
    })
    expect(turn2Eligible).toBe(false)
  })

  it('falls through to full runner for uploaded inputs/, mounted externalRefs, intakeData, cold handoff, or env disable', async () => {
    const withInput = await createRuntimeHarness({
      projectFiles: [{ id: 'fil_in', area: 'inputs', path: 'spec.pdf', sha256: 'x', bytes: 1200 }],
    })
    await executeFrontdeskOrSingleTurn(
      withInput.ctx,
      {
        project: withInput.project,
        state: makeWatchState(),
        reason: 'customer_events',
        newCustomerEvents: [makeCustomerEvent('你好', 50)],
        targetSeq: 50,
      },
      async () => {},
    )
    expect(withInput.runnerCalls).toHaveLength(1)
    expect(withInput.logs.some((l) => l.event === 'instant_greeting_replied')).toBe(false)

    const withRef = await createRuntimeHarness({
      externalRefs: [
        { refId: 'ref_1', sourceKind: 'project', mountName: 'docs', mountRelPath: 'a.md', filename: 'a.md', sourceFileId: 'fil_9', mimeType: 'text/markdown' },
      ],
    })
    await executeFrontdeskOrSingleTurn(
      withRef.ctx,
      {
        project: withRef.project,
        state: makeWatchState(),
        reason: 'customer_events',
        newCustomerEvents: [makeCustomerEvent('你好', 50)],
        targetSeq: 50,
      },
      async () => {},
    )
    expect(withRef.runnerCalls).toHaveLength(1)

    const baseInput = {
      lane: 'frontdesk' as const,
      currentConversationId: null,
      turnCount: 0,
      compactSeedPromptText: null,
      slashBatch: analyzeCustomerBatchSlashIsolation([makeCustomerEvent('你好', 50)]),
      effectiveSlashDirective: null,
      claimedProject: makeProject(),
      activeWorkerCount: 0,
      hasPostEvent: true,
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerEvent('你好', 50)],
      preTurnReplies: [],
      preTurnMeshItems: [],
    }
    expect(canTryInstantFirstTurnGreeting(baseInput)).toBe(true)
    expect(canTryInstantFirstTurnGreeting({ ...baseInput, disableEnv: '1' })).toBe(false)
    expect(canTryInstantFirstTurnGreeting({ ...baseInput, claimedProject: makeProject({ handoffSummarySeq: 12 }) })).toBe(false)
    expect(canTryInstantFirstTurnGreeting({ ...baseInput, claimedProject: makeProject({ deliveryReleaseMode: 'manual_release' as never }) })).toBe(false)
    expect(canTryInstantFirstTurnGreeting({ ...baseInput, claimedProject: makeProject({ workflowMode: 'consult', uploadUnlocked: false }) })).toBe(false)
    expect(canTryInstantFirstTurnGreeting({ ...baseInput, claimedProject: makeProject({ intakeData: { entry: 'devops_new_project', requirement: '预约系统' } }) })).toBe(false)
  })

  it('falls through on transient postEvent failure and steps down cleanly when lease-fenced', async () => {
    const transient = await createRuntimeHarness({
      postEventImpl: async () => {
        throw new Error('500 transient error')
      },
    })
    await executeFrontdeskOrSingleTurn(
      transient.ctx,
      {
        project: transient.project,
        state: makeWatchState(),
        reason: 'customer_events',
        newCustomerEvents: [makeCustomerEvent('你好', 50)],
        targetSeq: 50,
      },
      async () => {},
    )
    expect(transient.logs.some((l) => l.event === 'instant_greeting_post_failed')).toBe(true)
    expect(transient.runnerCalls).toHaveLength(1)

    let fencedNow = false
    const fenced = await createRuntimeHarness({
      leaseFencedOut: () => fencedNow,
      postEventImpl: async () => {
        fencedNow = true
        throw new Error('409 stale_lease_epoch')
      },
    })
    await executeFrontdeskOrSingleTurn(
      fenced.ctx,
      {
        project: fenced.project,
        state: makeWatchState({ lastHandledSeq: 49 }),
        reason: 'customer_events',
        newCustomerEvents: [makeCustomerEvent('你好', 50)],
        targetSeq: 50,
      },
      async () => {},
    )
    expect(fenced.logs.some((l) => l.event === 'instant_greeting_stepped_down_lease_fenced')).toBe(true)
    expect(fenced.runnerCalls).toHaveLength(0)
    expect(await readWatchState(fenced.workDir, fenced.project.id)).toBeNull()
  })
})
