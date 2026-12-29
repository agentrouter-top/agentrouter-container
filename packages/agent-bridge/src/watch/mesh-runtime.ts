// Watch Daemon runtime orchestration for AgentEvents mesh & external-ingest signals.
// Extracted from `watch.ts` (P1-6) so mesh ingestion, per-project burst coalescing,
// pending-turn wakeup checks, authoritative post-claim `reserve_only` / `manual_release`
// deferral (P1-5), and post-turn delivery settlement live in a cohesive, bounded module.
import type { PlatformSignal, Project } from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from '../client.ts'
import {
  MeshWakeupBurstCoalescer,
  getWorkDirMeshBurstCoalescer,
  isSandboxMeshBurstHolding,
  pruneConsumedMeshBurstKeys,
  resolveMeshWakeupTiming,
  type MeshBurstFlushInfo,
} from './mesh-burst-coalescer.ts'
import {
  enqueueMeshItemAtomic,
  evaluateMeshItemWakeup,
  hasWakeableMeshItems,
  markMeshItemsConsumedAtomic,
  parseMeshSignalToInboxItem,
  readPendingMeshItems,
  recordMeshItemAttemptAtomic,
  writeWatchMeshCursorAtomic,
  type PendingMeshInboxItem,
} from './mesh-inbox.ts'

export {
  DEFAULT_MESH_WAKEUP_DEBOUNCE_MS,
  DEFAULT_MESH_WAKEUP_MAX_WAIT_MS,
  MeshWakeupBurstCoalescer,
  cancelAllMeshBurstWakeups,
  getWorkDirMeshBurstCoalescer,
  isSandboxMeshBurstHolding,
  pruneConsumedMeshBurstKeys,
  resolveMeshWakeupTiming,
  type MeshBurstCoalescerOptions,
  type MeshBurstFlushInfo,
  type MeshBurstScheduleOptions,
  type MeshBurstScheduleResult,
} from './mesh-burst-coalescer.ts'

export type WatchLogFn = (
  level: 'INFO' | 'WARN' | 'ERROR',
  event: string,
  fields?: Record<string, string | number | boolean | null | undefined>,
) => void

export interface WatchMeshRuntimeContext {
  readonly stopping: boolean
  readonly draining: boolean
  readonly agentId: string
  readonly executorId: string
  readonly workDir: string
  readonly secretsToRedact: readonly string[]
  readonly maxConcurrentFrontdesk: number
  readonly frontdeskActiveRuns: ReadonlySet<string>
  readonly frontdeskEvaluating: ReadonlySet<string>
  readonly frontdeskPendingRecheck: Set<string>
  readonly knownProjects: Map<string, Project>
  readonly client: Pick<AgentBridgeClient, 'listProjects' | 'ackMeshDelivery'> &
    Partial<Pick<AgentBridgeClient, 'getProject'>>
  readonly log: WatchLogFn
  readonly resolveProjectSandboxDir: (projectId: string) => string
  readonly advancePlatformReplyCursor: (seq: number) => Promise<void>
  readonly isProjectDrainingOnPeer: (projectId: string) => Promise<boolean>
  readonly scheduleWakeup: (projectId: string) => void
  readonly isTerminalProjectStatus: (status: Project['status']) => boolean
  readonly isLeaseExpired: (leaseExpiresAt: string | null, nowMs: number) => boolean
  readonly isContactMuted?: (projectId: string, senderUri: string) => Promise<boolean>
  readonly burstCoalescer?: MeshWakeupBurstCoalescer
  readonly meshWakeupDebounceMs?: number
  readonly meshWakeupMaxWaitMs?: number
}

/**
 * Non-interrupting ingestion state machine for AgentEvents mesh & external-ingest signals.
 * Persists durably into `<sandboxDir>/.ar-mesh-inbox.json`, batches rapid bursts via a
 * per-project trailing debounce + max-wait window, honors `passive_index` (0 tokens) and
 * PR #94 `reserve_only` quota deferral (`deferred_quota`), and NEVER aborts an active turn.
 */
export async function processIncomingMeshSignal(
  ctx: WatchMeshRuntimeContext,
  signal: PlatformSignal,
  options: { deferSchedule?: boolean; debounceMs?: number; maxWaitMs?: number } = {},
): Promise<{ status: string; dedupeKey?: string; coalescedCount?: number; delayMs?: number }> {
  if (ctx.stopping || ctx.draining) {
    return { status: 'stopping' }
  }

  const parsed = parseMeshSignalToInboxItem(signal, {
    secrets: ctx.secretsToRedact,
  })
  if (!parsed) {
    await ctx.advancePlatformReplyCursor(signal.seq)
    return { status: 'ignored' }
  }

  const { item } = parsed
  let project = ctx.knownProjects.get(item.projectId)
  if (!project && typeof ctx.client.getProject === 'function') {
    try {
      const fetched = await ctx.client.getProject(item.projectId)
      if (fetched?.project) {
        ctx.knownProjects.set(fetched.project.id, fetched.project)
        project = fetched.project
      }
    } catch {
      // Non-fatal: fall through to listProjects fallback
    }
  }
  if (!project && typeof ctx.client.listProjects === 'function') {
    try {
      const refreshed = await ctx.client.listProjects({ limit: 100 })
      for (const p of refreshed.projects) {
        ctx.knownProjects.set(p.id, p)
      }
      project = ctx.knownProjects.get(item.projectId)
    } catch {
      // Non-fatal
    }
  }

  if (!project) {
    await ctx.advancePlatformReplyCursor(signal.seq)
    return { status: 'ignored_unknown_project', dedupeKey: item.dedupeKey }
  }

  if (ctx.isTerminalProjectStatus(project.status)) {
    await ctx.advancePlatformReplyCursor(signal.seq)
    return { status: 'ignored_terminal', dedupeKey: item.dedupeKey }
  }

  const nowMs = Date.now()
  const ownedByOther =
    project.claimedBy !== null &&
    (project.claimedBy !== ctx.agentId ||
      (Boolean(project.preferredExecutorId) && project.preferredExecutorId !== ctx.executorId)) &&
    !ctx.isLeaseExpired(project.leaseExpiresAt, nowMs)
  if (ownedByOther) {
    await ctx.advancePlatformReplyCursor(signal.seq)
    return { status: 'ignored_other_agent', dedupeKey: item.dedupeKey }
  }

  if (parsed.hopClamped) {
    ctx.log('WARN', 'mesh_hop_clamped', {
      projectId: item.projectId,
      signalId: item.signalId,
      traceId: item.traceId,
      hopCount: item.hopCount,
      maxHops: item.maxHops,
    })
  }
  if (parsed.wakeupClamped) {
    ctx.log('WARN', 'mesh_wakeup_clamped', {
      projectId: item.projectId,
      signalId: item.signalId,
      trustLevel: item.trustLevel,
      wakeupPolicy: item.wakeupPolicy,
    })
  }

  const senderUriForMute = item.externalMeta?.senderUri ?? item.fromUri
  if (senderUriForMute && ctx.isContactMuted) {
    const muted = await ctx.isContactMuted(item.projectId, senderUriForMute).catch(() => false)
    if (muted) {
      item.contactMuted = true
      item.wakeupPolicy = 'passive_index'
    }
  }

  const sandboxDir = ctx.resolveProjectSandboxDir(item.projectId)
  const enqueueRes = await enqueueMeshItemAtomic(sandboxDir, item)
  await ctx.advancePlatformReplyCursor(signal.seq)
  await writeWatchMeshCursorAtomic(ctx.workDir, signal.seq).catch(() => {})

  if (!enqueueRes.enqueued) {
    ctx.log('INFO', 'mesh_item_duplicate_skipped', {
      projectId: item.projectId,
      signalId: item.signalId,
      dedupeKey: item.dedupeKey,
    })
    return { status: 'duplicate', dedupeKey: item.dedupeKey }
  }

  const wakeupDecision = evaluateMeshItemWakeup(item, project)
  if (wakeupDecision === 'passive_index') {
    ctx.log('INFO', 'mesh_item_passive_indexed', {
      projectId: item.projectId,
      signalId: item.signalId,
      kind: item.kind,
      topic: item.topic,
    })
    return { status: 'passive_indexed', dedupeKey: item.dedupeKey }
  }

  if (wakeupDecision === 'deferred_quota') {
    ctx.log('INFO', 'mesh_item_deferred_quota', {
      projectId: item.projectId,
      signalId: item.signalId,
      kind: item.kind,
      wakeupPolicy: item.wakeupPolicy,
      workerQuotaState: project.usageSummary?.laneQuota?.workerQuotaState ?? 'unknown',
    })
    if (item.deliveryId && typeof ctx.client.ackMeshDelivery === 'function') {
      await ctx.client
        .ackMeshDelivery(item.deliveryId, {
          status: 'deferred_quota',
          errorCode:
            project.deliveryReleaseMode === 'manual_release'
              ? 'manual_release'
              : 'reserve_only',
        })
        .catch(() => {})
    }
    return { status: 'deferred_quota', dedupeKey: item.dedupeKey }
  }

  if (options.deferSchedule) {
    return { status: 'enqueued_wakeup', dedupeKey: item.dedupeKey }
  }

  if (ctx.stopping || ctx.draining) {
    return { status: 'stopping', dedupeKey: item.dedupeKey }
  }

  if (await ctx.isProjectDrainingOnPeer(item.projectId)) {
    ctx.log('INFO', 'mesh_item_deferred_draining_peer', {
      projectId: item.projectId,
      signalId: item.signalId,
      dedupeKey: item.dedupeKey,
    })
    return { status: 'deferred_draining_peer', dedupeKey: item.dedupeKey }
  }

  const coalescer = ctx.burstCoalescer ?? getWorkDirMeshBurstCoalescer(ctx.workDir)
  const timing = resolveMeshWakeupTiming({
    debounceMs: options.debounceMs ?? ctx.meshWakeupDebounceMs,
    maxWaitMs: options.maxWaitMs ?? ctx.meshWakeupMaxWaitMs,
  })
  const flushWakeup = (info: MeshBurstFlushInfo) => {
    if (ctx.stopping || ctx.draining) return
    ctx.log('INFO', 'mesh_wakeup_scheduled', {
      projectId: info.projectId,
      signalId: item.signalId,
      kind: item.kind,
      wakeupPolicy: item.wakeupPolicy,
      decision: wakeupDecision,
      coalescedCount: info.coalescedCount,
      waitedMs: info.waitedMs,
      flushReason: info.reason,
    })
    ctx.scheduleWakeup(info.projectId)
  }

  if (ctx.frontdeskActiveRuns.has(item.projectId) || ctx.frontdeskEvaluating.has(item.projectId)) {
    ctx.frontdeskPendingRecheck.add(item.projectId)
    if (timing.debounceMs > 0) {
      coalescer.schedule(item.projectId, {
        sandboxDir,
        dedupeKey: item.dedupeKey,
        debounceMs: timing.debounceMs,
        maxWaitMs: timing.maxWaitMs,
        onFlush: flushWakeup,
      })
    }
    ctx.log('INFO', 'mesh_item_queued_busy', {
      projectId: item.projectId,
      signalId: item.signalId,
      dedupeKey: item.dedupeKey,
    })
    return { status: 'queued_busy', dedupeKey: item.dedupeKey }
  }

  const sched = coalescer.schedule(item.projectId, {
    sandboxDir,
    dedupeKey: item.dedupeKey,
    debounceMs: timing.debounceMs,
    maxWaitMs: timing.maxWaitMs,
    onFlush: flushWakeup,
  })
  if (sched.status === 'scheduled' || sched.status === 'coalesced') {
    ctx.log('INFO', 'mesh_wakeup_coalescing', {
      projectId: item.projectId,
      signalId: item.signalId,
      dedupeKey: item.dedupeKey,
      coalescedCount: sched.coalescedCount,
      delayMs: sched.delayMs,
    })
  }
  return {
    status: 'wakeup_scheduled',
    dedupeKey: item.dedupeKey,
    coalescedCount: sched.coalescedCount,
    delayMs: sched.delayMs,
  }
}

/**
 * Shared idle-path check: reads pending `.ar-mesh-inbox.json` items and triggers a `mesh_event`
 * turn only when wakeable items exist, no burst-coalescing window is still open, and the daemon
 * has capacity. Immediate customer text turns bypass this function completely.
 */
export async function tryTriggerPendingMeshTurn<T>(params: {
  sandboxDir: string
  project: Project
  stopping: boolean
  draining: boolean
  activeRuns: number
  maxConcurrentRuns: number
  launch: (pendingMesh: PendingMeshInboxItem[]) => T
  ignoreCoalescing?: boolean
  nowMs?: number
}): Promise<T | null> {
  if (!params.ignoreCoalescing && isSandboxMeshBurstHolding(params.sandboxDir, params.nowMs)) {
    return null
  }
  const pendingMesh = await readPendingMeshItems(params.sandboxDir)
  if (!hasWakeableMeshItems(pendingMesh, params.project)) {
    return null
  }
  if (params.stopping || params.draining || params.activeRuns >= params.maxConcurrentRuns) {
    return null
  }
  return params.launch(pendingMesh)
}

/**
 * Authoritative post-claim guard (P1-5): re-checks freshly claimed `project` against
 * `deliveryReleaseMode === 'manual_release'` and PR #94 `workerQuotaState === 'reserve_only'`
 * BEFORE launching a `mesh_event` LLM turn. Prevents stale-cache quota/reserve bypasses.
 */
export async function checkPostClaimMeshWakeup(params: {
  claimedProject: Project
  sandboxDir: string
  lane: string
  client: Pick<AgentBridgeClient, 'ackMeshDelivery'>
  log: WatchLogFn
}): Promise<{ shouldProceed: boolean; pendingCount: number }> {
  const pendingMesh = await readPendingMeshItems(params.sandboxDir)
  if (hasWakeableMeshItems(pendingMesh, params.claimedProject)) {
    return { shouldProceed: true, pendingCount: pendingMesh.length }
  }

  const errorCode =
    params.claimedProject.deliveryReleaseMode === 'manual_release'
      ? 'manual_release'
      : 'reserve_only'
  params.log('INFO', 'mesh_event_post_claim_deferred_quota', {
    projectId: params.claimedProject.id,
    lane: params.lane,
    deliveryReleaseMode: params.claimedProject.deliveryReleaseMode,
    workerQuotaState: params.claimedProject.usageSummary?.laneQuota?.workerQuotaState ?? 'unknown',
    pendingCount: pendingMesh.length,
    errorCode,
  })

  if (typeof params.client.ackMeshDelivery === 'function') {
    for (const item of pendingMesh) {
      if (
        item.deliveryId &&
        evaluateMeshItemWakeup(item, params.claimedProject) === 'deferred_quota'
      ) {
        await params.client
          .ackMeshDelivery(item.deliveryId, { status: 'deferred_quota', errorCode })
          .catch(() => {})
      }
    }
  }
  return { shouldProceed: false, pendingCount: pendingMesh.length }
}

export async function settleTurnMeshItemsSuccess(params: {
  sandboxDir: string
  items: readonly PendingMeshInboxItem[]
  dedupeKeys: readonly string[]
  client: Pick<AgentBridgeClient, 'ackMeshDelivery'>
}): Promise<void> {
  if (params.dedupeKeys.length === 0) return
  await markMeshItemsConsumedAtomic(params.sandboxDir, params.dedupeKeys)
  pruneConsumedMeshBurstKeys(params.sandboxDir, params.dedupeKeys)
  if (typeof params.client.ackMeshDelivery === 'function') {
    for (const item of params.items) {
      if (item.deliveryId) {
        await params.client.ackMeshDelivery(item.deliveryId, { status: 'acked' }).catch(() => {})
      }
    }
  }
}

export async function settleTurnMeshItemsFailure(params: {
  projectId: string
  sandboxDir: string
  dedupeKeys: readonly string[]
  client: Pick<AgentBridgeClient, 'ackMeshDelivery'>
  log: WatchLogFn
}): Promise<void> {
  if (params.dedupeKeys.length === 0) return
  const { dropped } = await recordMeshItemAttemptAtomic(params.sandboxDir, params.dedupeKeys).catch(
    () => ({ dropped: [] as PendingMeshInboxItem[] }),
  )
  for (const item of dropped) {
    params.log('ERROR', 'mesh_item_dropped_max_attempts', {
      projectId: params.projectId,
      signalId: item.signalId,
      dedupeKey: item.dedupeKey,
      attempts: item.attempts,
    })
    if (item.deliveryId && typeof params.client.ackMeshDelivery === 'function') {
      await params.client
        .ackMeshDelivery(item.deliveryId, { status: 'dropped', errorCode: 'max_attempts' })
        .catch(() => {})
    }
  }
}
