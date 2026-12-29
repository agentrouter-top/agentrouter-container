import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProjectSchema, type PlatformSignal, type Project } from '@agentrouter-top/container-protocol'
import {
  DEFAULT_MESH_WAKEUP_DEBOUNCE_MS,
  DEFAULT_MESH_WAKEUP_MAX_WAIT_MS,
  MeshWakeupBurstCoalescer,
  cancelAllMeshBurstWakeups,
  getWorkDirMeshBurstCoalescer,
  isSandboxMeshBurstHolding,
  processIncomingMeshSignal,
  resolveMeshWakeupTiming,
  settleTurnMeshItemsSuccess,
  tryTriggerPendingMeshTurn,
  type MeshBurstFlushInfo,
  type WatchMeshRuntimeContext,
} from '../src/watch/mesh-runtime.ts'
import { readPendingMeshItems } from '../src/watch/mesh-inbox.ts'

const tempDirs: string[] = []
const createdWorkDirs: string[] = []

async function makeWorkDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  createdWorkDirs.push(dir)
  return dir
}

function makeProject(id = 'prj_8b829145-6c2'): Project {
  const nowIso = '2026-12-29T03:33:50.000Z'
  return ProjectSchema.parse({
    id,
    containerId: 'generic-workspace-v1',
    subject: 'usr_1',
    title: 'Mesh Burst Test Project',
    status: 'in_progress',
    workflowMode: 'direct',
    uploadUnlocked: true,
    deliveryReleaseMode: 'auto',
    currentStageId: null,
    intakeData: {},
    mountedVaultProfileId: null,
    claimedBy: 'agent-1',
    preferredExecutorId: 'exec-1',
    leaseExpiresAt: '2026-12-29T05:00:00.000Z',
    activeHoldId: null,
    lastEventSeq: 10,
    createdAt: nowIso,
    updatedAt: nowIso,
  })
}

function makeMeshSignal(seq: number, deliveryId: string, projectId = 'prj_8b829145-6c2'): PlatformSignal {
  return {
    seq,
    id: `sig_${deliveryId}`,
    topic: 'agent.mesh_message',
    projectId,
    fromUri: 'agent://project/prj_src/frontdesk',
    toUri: `agent://project/${projectId}/frontdesk`,
    wakeupPolicy: 'when_idle',
    trustLevel: 'trusted_project',
    source: 'agent_mesh',
    actorRole: 'agent',
    actorId: 'prj_src',
    title: `Batch signal ${deliveryId}`,
    summary: `Summary for ${deliveryId}`,
    severity: 'info',
    payload: {
      mesh: {
        deliveryId,
        fromUri: 'agent://project/prj_src/frontdesk',
        toUri: `agent://project/${projectId}/frontdesk`,
        traceId: `trc_${deliveryId}`,
        hopCount: 0,
        maxHops: 3,
        expectReply: false,
        wakeupPolicy: 'when_idle',
        trustLevel: 'trusted_project',
      },
    },
    createdAt: new Date(Date.now()).toISOString(),
  } as unknown as PlatformSignal
}

function makeMeshCtx(params: {
  workDir: string
  project: Project
  scheduled: string[]
  logs: Array<{ level: string; event: string; fields?: Record<string, unknown> }>
  burstCoalescer?: MeshWakeupBurstCoalescer
  debounceMs?: number
  maxWaitMs?: number
  frontdeskActiveRuns?: Set<string>
}): WatchMeshRuntimeContext {
  const knownProjects = new Map<string, Project>([[params.project.id, params.project]])
  return {
    stopping: false,
    draining: false,
    agentId: 'agent-1',
    executorId: 'exec-1',
    workDir: params.workDir,
    secretsToRedact: [],
    maxConcurrentFrontdesk: 2,
    frontdeskActiveRuns: params.frontdeskActiveRuns ?? new Set<string>(),
    frontdeskEvaluating: new Set<string>(),
    frontdeskPendingRecheck: new Set<string>(),
    knownProjects,
    client: {
      listProjects: vi.fn(async () => ({ projects: [params.project] })),
      ackMeshDelivery: vi.fn(async () => ({ ok: true, changed: true })) as unknown as WatchMeshRuntimeContext['client']['ackMeshDelivery'],
    },
    log: (level, event, fields) => params.logs.push({ level, event, fields }),
    resolveProjectSandboxDir: (pid) => path.join(params.workDir, pid),
    advancePlatformReplyCursor: async () => {},
    isProjectDrainingOnPeer: async () => false,
    scheduleWakeup: (pid) => params.scheduled.push(pid),
    isTerminalProjectStatus: (status) => status === 'completed' || status === 'cancelled',
    isLeaseExpired: () => false,
    burstCoalescer: params.burstCoalescer,
    meshWakeupDebounceMs: params.debounceMs,
    meshWakeupMaxWaitMs: params.maxWaitMs,
  }
}

afterEach(async () => {
  vi.useRealTimers()
  while (createdWorkDirs.length > 0) {
    cancelAllMeshBurstWakeups(createdWorkDirs.pop()!)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('MeshWakeupBurstCoalescer & mesh-runtime burst coalescing', () => {
  it('resolves defaults (2500ms / 6000ms), supports 0ms test override and env overrides, and enforces maxWaitMs cap without starvation', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)

    expect(resolveMeshWakeupTiming({}, {})).toEqual({
      debounceMs: DEFAULT_MESH_WAKEUP_DEBOUNCE_MS,
      maxWaitMs: DEFAULT_MESH_WAKEUP_MAX_WAIT_MS,
    })
    expect(resolveMeshWakeupTiming({ debounceMs: 0 }, {})).toEqual({
      debounceMs: 0,
      maxWaitMs: DEFAULT_MESH_WAKEUP_MAX_WAIT_MS,
    })
    expect(
      resolveMeshWakeupTiming({}, { AR_WATCH_MESH_DEBOUNCE_MS: '1200', AR_WATCH_MESH_MAX_WAIT_MS: '4500' }),
    ).toEqual({ debounceMs: 1200, maxWaitMs: 4500 })

    // Continuous stream of signals every 1000ms must still flush at maxWaitMs (6000ms)
    const flushes: MeshBurstFlushInfo[] = []
    const coalescer = new MeshWakeupBurstCoalescer({ nowFn: () => Date.now() })
    for (let i = 0; i < 6; i += 1) {
      coalescer.schedule('prj_stream', {
        sandboxDir: '/tmp/sb-stream',
        dedupeKey: `mesh_del:${i + 1}`,
        onFlush: (info) => flushes.push(info),
      })
      vi.advanceTimersByTime(1_000)
    }
    expect(flushes).toHaveLength(1)
    expect(flushes[0]).toMatchObject({
      projectId: 'prj_stream',
      coalescedCount: 6,
      reason: 'max_wait',
      waitedMs: DEFAULT_MESH_WAKEUP_MAX_WAIT_MS,
    })
    expect(coalescer.pendingCount).toBe(0)
  })

  it('batches 4 rapid mesh_del:* signals into 1 single wakeup, holds off mid-window polls, and keeps 0ms override immediate', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-12-29T03:33:53.000Z'))

    const workDir = await makeWorkDir('ar-mesh-burst-4-')
    const project = makeProject('prj_8b829145-6c2')
    const sandboxDir = path.join(workDir, project.id)
    const scheduled: string[] = []
    const logs: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = []
    const ctx = makeMeshCtx({ workDir, project, scheduled, logs })

    // 4 rapid mesh_del:* signals arrive over 1.2s (t = 0, 300, 700, 1200ms)
    await processIncomingMeshSignal(ctx, makeMeshSignal(101, 'mdl_1', project.id))
    vi.advanceTimersByTime(300)
    await processIncomingMeshSignal(ctx, makeMeshSignal(102, 'mdl_2', project.id))
    vi.advanceTimersByTime(400)
    await processIncomingMeshSignal(ctx, makeMeshSignal(103, 'mdl_3', project.id))
    vi.advanceTimersByTime(500)
    await processIncomingMeshSignal(ctx, makeMeshSignal(104, 'mdl_4', project.id))

    expect(scheduled).toHaveLength(0)
    expect(isSandboxMeshBurstHolding(sandboxDir, Date.now())).toBe(true)

    // Mid-window periodic poll hitting tryTriggerPendingMeshTurn MUST hold off instead of splitting into 2 turns
    const midPollLaunch = vi.fn(() => 'launched')
    const midPollRes = await tryTriggerPendingMeshTurn({
      sandboxDir,
      project,
      stopping: false,
      draining: false,
      activeRuns: 0,
      maxConcurrentRuns: 2,
      launch: midPollLaunch,
      nowMs: Date.now(),
    })
    expect(midPollRes).toBeNull()
    expect(midPollLaunch).not.toHaveBeenCalled()

    // Advance 2500ms after the 4th signal -> flushes ONCE with all 4 signals batched in inbox!
    vi.advanceTimersByTime(2_500)
    expect(scheduled).toEqual([project.id])
    expect(isSandboxMeshBurstHolding(sandboxDir, Date.now())).toBe(false)

    const scheduledLog = logs.find((l) => l.event === 'mesh_wakeup_scheduled')
    expect(scheduledLog?.fields).toMatchObject({
      projectId: project.id,
      coalescedCount: 4,
      flushReason: 'debounce',
    })

    let batchedCount = 0
    const afterFlush = await tryTriggerPendingMeshTurn({
      sandboxDir,
      project,
      stopping: false,
      draining: false,
      activeRuns: 0,
      maxConcurrentRuns: 2,
      launch: (items) => {
        batchedCount = items.length
        return 'batched_turn'
      },
      nowMs: Date.now(),
    })
    expect(afterFlush).toBe('batched_turn')
    expect(batchedCount).toBe(4)

    // 0ms test override flushes immediately with zero delay
    const workDirZero = await makeWorkDir('ar-mesh-burst-zero-')
    const scheduledZero: string[] = []
    const ctxZero = makeMeshCtx({
      workDir: workDirZero,
      project: makeProject('prj_zero'),
      scheduled: scheduledZero,
      logs: [],
      debounceMs: 0,
    })
    const resZero = await processIncomingMeshSignal(ctxZero, makeMeshSignal(201, 'mdl_z1', 'prj_zero'))
    expect(resZero).toMatchObject({ status: 'wakeup_scheduled', delayMs: 0, coalescedCount: 1 })
    expect(scheduledZero).toEqual(['prj_zero'])
  })

  it('tears down pending burst timers cleanly on stop/drain and selectively prunes consumed keys on immediate customer turns', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(2_000_000)

    // 1. Clean teardown on stop/drain -> 0 stale wakeups ever fire after cancelAllMeshBurstWakeups
    const workDirDrain = await makeWorkDir('ar-mesh-burst-drain-')
    const projectDrain = makeProject('prj_drain_mesh')
    const scheduledDrain: string[] = []
    const ctxDrain = makeMeshCtx({
      workDir: workDirDrain,
      project: projectDrain,
      scheduled: scheduledDrain,
      logs: [],
    })
    await processIncomingMeshSignal(ctxDrain, makeMeshSignal(301, 'mdl_d1', projectDrain.id))
    expect(getWorkDirMeshBurstCoalescer(workDirDrain).pendingCount).toBe(1)

    expect(cancelAllMeshBurstWakeups(workDirDrain)).toBe(1)
    expect(isSandboxMeshBurstHolding(path.join(workDirDrain, projectDrain.id), Date.now())).toBe(false)
    vi.advanceTimersByTime(10_000)
    expect(scheduledDrain).toHaveLength(0)

    // 2. Selective pruning when an immediate customer turn consumes mdl_c1 while mdl_c2 arrived later
    const workDirCust = await makeWorkDir('ar-mesh-burst-cust-')
    const projectCust = makeProject('prj_cust_interleave')
    const sandboxCust = path.join(workDirCust, projectCust.id)
    const scheduledCust: string[] = []
    const ctxCust = makeMeshCtx({
      workDir: workDirCust,
      project: projectCust,
      scheduled: scheduledCust,
      logs: [],
    })
    await processIncomingMeshSignal(ctxCust, makeMeshSignal(401, 'mdl_c1', projectCust.id))
    vi.advanceTimersByTime(500)
    await processIncomingMeshSignal(ctxCust, makeMeshSignal(402, 'mdl_c2', projectCust.id))

    const pendingBefore = await readPendingMeshItems(sandboxCust)
    expect(pendingBefore).toHaveLength(2)

    // Customer turn only consumed mdl_c1 -> timer MUST stay alive for mdl_c2!
    await settleTurnMeshItemsSuccess({
      sandboxDir: sandboxCust,
      items: [pendingBefore[0]!],
      dedupeKeys: [pendingBefore[0]!.dedupeKey],
      client: ctxCust.client,
    })
    expect(isSandboxMeshBurstHolding(sandboxCust, Date.now())).toBe(true)

    // After debounce elapses -> mdl_c2 triggers its wakeup cleanly!
    vi.advanceTimersByTime(2_500)
    expect(scheduledCust).toEqual([projectCust.id])

    // If all pending keys are consumed by an immediate customer turn -> obsolete timer is cancelled with 0 extra wakeup
    const scheduledCust2: string[] = []
    const ctxCust2 = makeMeshCtx({
      workDir: workDirCust,
      project: projectCust,
      scheduled: scheduledCust2,
      logs: [],
    })
    await processIncomingMeshSignal(ctxCust2, makeMeshSignal(403, 'mdl_c3', projectCust.id))
    const pendingC3 = await readPendingMeshItems(sandboxCust)
    await settleTurnMeshItemsSuccess({
      sandboxDir: sandboxCust,
      items: pendingC3,
      dedupeKeys: pendingC3.map((i) => i.dedupeKey),
      client: ctxCust2.client,
    })
    vi.advanceTimersByTime(5_000)
    expect(scheduledCust2).toHaveLength(0)
  })
})
