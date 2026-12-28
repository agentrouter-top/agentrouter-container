// Transcript cursor tracking, per-project dirty usage mutex/persistence, FIFO flush & submission.
import { isProjectQuotaBlocked, type CliStreamProfile, type Project } from '@agentrouter-top/container-protocol'
import { BridgeHttpError } from '../client.ts'
import { TurnEdgeBudget, redactSecrets } from '../edge-filter.ts'
import { collectBaselineTreeCursors } from '../subagent-tree.ts'
import type { WatchDaemonContext } from './daemon-context.ts'
import { updateWatchStateAtomic } from './profile-lease-runtime.ts'
import { isLeaseExpired, readWatchState } from './state.ts'
import type { WatchLane } from './types.ts'
import {
  readPendingUsageEntries,
  writePendingUsageEntriesAtomic,
  type DirtyUsageReportEntry,
} from './usage-metering.ts'

export async function ensureTrackedTranscriptCursor(
  ctx: WatchDaemonContext,
  projectId: string,
  conversationId: string | null | undefined,
): Promise<void> {
  if (ctx.config.runner !== 'agy' || !conversationId || !conversationId.trim()) {
    return
  }
  const cleanConvId = conversationId.trim()
  await updateWatchStateAtomic(ctx, projectId, (cur) => {
    if (Object.prototype.hasOwnProperty.call(cur.transcriptCursors, cleanConvId)) {
      return cur
    }
    return {
      ...cur,
      transcriptCursors: {
        ...cur.transcriptCursors,
        [cleanConvId]: -1,
      },
    }
  })
}

export async function snapshotBaselineTranscriptCursorIfNeeded(
  ctx: WatchDaemonContext,
  projectId: string,
  conversationId: string | null,
): Promise<number> {
  if (ctx.config.runner !== 'agy' || !conversationId) {
    return -1
  }
  const existingState = await readWatchState(
    ctx.config.workDir,
    projectId,
    ctx.getSandboxOptions(),
  )
  if (
    existingState &&
    Object.prototype.hasOwnProperty.call(existingState.transcriptCursors, conversationId)
  ) {
    return existingState.transcriptCursors[conversationId]!
  }
  // Pre-existing conversationId absent from transcriptCursors -> recursively snapshot current
  // highest step_index across root + any pre-existing child subagent transcripts BEFORE invoking runner!
  const baselineCursors = await collectBaselineTreeCursors({
    rootConversationId: conversationId,
    existingCursors: existingState?.transcriptCursors ?? {},
    retryDelaysMs: [0],
  })
  await updateWatchStateAtomic(ctx, projectId, (cur) => {
    const merged = { ...cur.transcriptCursors }
    let changed = false
    for (const [convId, cursor] of Object.entries(baselineCursors)) {
      if (!Object.prototype.hasOwnProperty.call(merged, convId)) {
        merged[convId] = cursor
        changed = true
      }
    }
    return changed ? { ...cur, transcriptCursors: merged } : cur
  })
  return baselineCursors[conversationId] ?? -1
}

export async function withPendingUsageLock<T>(
  ctx: WatchDaemonContext,
  projectId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = ctx.pendingUsageMutexes.get(projectId) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = prev.then(() => gate)
  ctx.pendingUsageMutexes.set(projectId, chained)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (ctx.pendingUsageMutexes.get(projectId) === chained) {
      ctx.pendingUsageMutexes.delete(projectId)
    }
  }
}

export async function persistDirtyUsageQueueUnlocked(
  ctx: WatchDaemonContext,
  projectId: string,
  entries: readonly DirtyUsageReportEntry[],
): Promise<void> {
  const sandboxDir = ctx.resolveProjectSandboxDir(projectId)
  await writePendingUsageEntriesAtomic(sandboxDir, entries).catch(() => {})
}

export function enqueueDirtyUsageReportUnlocked(
  ctx: WatchDaemonContext,
  projectId: string,
  entry: DirtyUsageReportEntry,
): void {
  let list = ctx.dirtyUsageProjects.get(projectId)
  if (!list) {
    list = []
    ctx.dirtyUsageProjects.set(projectId, list)
  }
  if (!list.some((item) => item.payload.idempotencyKey === entry.payload.idempotencyKey)) {
    list.push(entry)
  }
}

export async function enqueueAndPersistDirtyUsageReports(
  ctx: WatchDaemonContext,
  projectId: string,
  entries: readonly DirtyUsageReportEntry[],
): Promise<void> {
  if (entries.length === 0) return
  await withPendingUsageLock(ctx, projectId, async () => {
    for (const entry of entries) {
      enqueueDirtyUsageReportUnlocked(ctx, projectId, entry)
    }
    await persistDirtyUsageQueueUnlocked(
      ctx,
      projectId,
      ctx.dirtyUsageProjects.get(projectId) ?? [],
    )
  })
}

export async function hydratePersistedPendingUsage(
  ctx: WatchDaemonContext,
  projects: readonly Project[],
  drainingOtherProjects: ReadonlySet<string> = new Set(),
): Promise<void> {
  // If a project was previously draining on a Blue peer and is now released, force a fresh disk
  // hydration so Green never misses a `.ar-pending-usage.json` written right before Blue exited.
  for (const prevPid of [...ctx.previouslyDrainingProjects]) {
    if (!drainingOtherProjects.has(prevPid)) {
      ctx.previouslyDrainingProjects.delete(prevPid)
      ctx.loadedPendingUsageProjects.delete(prevPid)
    }
  }
  for (const pid of drainingOtherProjects) {
    ctx.previouslyDrainingProjects.add(pid)
  }

  for (const project of projects) {
    if (drainingOtherProjects.has(project.id)) continue
    if (ctx.loadedPendingUsageProjects.has(project.id)) continue
    ctx.loadedPendingUsageProjects.add(project.id)
    const sandboxDir = ctx.resolveProjectSandboxDir(project.id)
    const persisted = await readPendingUsageEntries(sandboxDir)
    if (persisted.length === 0) continue
    await withPendingUsageLock(ctx, project.id, async () => {
      for (const entry of persisted) {
        enqueueDirtyUsageReportUnlocked(ctx, project.id, entry)
      }
    })
  }
}

export function isProjectOwnedByOther(
  ctx: WatchDaemonContext,
  project: Project,
  nowMs: number,
): boolean {
  return (
    project.claimedBy !== null &&
    (project.claimedBy !== ctx.client.agentId ||
      (Boolean(project.preferredExecutorId) && project.preferredExecutorId !== ctx.executorId)) &&
    !isLeaseExpired(project.leaseExpiresAt, nowMs)
  )
}

export async function applyReportedUsageCursors(
  ctx: WatchDaemonContext,
  projectId: string,
  entry: DirtyUsageReportEntry,
): Promise<void> {
  if (entry.nextCursors && Object.keys(entry.nextCursors).length > 0) {
    const finalCursors = entry.nextCursors
    await updateWatchStateAtomic(ctx, projectId, (cur) => {
      const merged = { ...cur.transcriptCursors }
      for (const [cid, val] of Object.entries(finalCursors)) {
        merged[cid] = Math.max(merged[cid] ?? -1, val)
      }
      return { ...cur, transcriptCursors: merged }
    })
  } else if (entry.conversationId && entry.maxStepIndex !== null) {
    const convId = entry.conversationId
    const maxStep = entry.maxStepIndex
    await updateWatchStateAtomic(ctx, projectId, (cur) => ({
      ...cur,
      transcriptCursors: {
        ...cur.transcriptCursors,
        [convId]: Math.max(cur.transcriptCursors[convId] ?? -1, maxStep),
      },
    }))
  }
}

export async function flushDirtyUsageReports(
  ctx: WatchDaemonContext,
  drainingOtherProjects: ReadonlySet<string> = new Set(),
): Promise<void> {
  if (ctx.dirtyUsageProjects.size === 0 || typeof ctx.client.reportUsage !== 'function') return
  for (const projectId of [...ctx.dirtyUsageProjects.keys()]) {
    if (drainingOtherProjects.has(projectId)) continue
    await withPendingUsageLock(ctx, projectId, async () => {
      if (drainingOtherProjects.has(projectId)) return
      const queue = [...(ctx.dirtyUsageProjects.get(projectId) ?? [])]
      if (queue.length === 0) return

      const remaining: DirtyUsageReportEntry[] = []
      for (let i = 0; i < queue.length; i += 1) {
        const item = queue[i]!
        try {
          const res = await ctx.client.reportUsage(projectId, item.payload)
          ctx.knownProjects.set(projectId, res.project)
          await applyReportedUsageCursors(ctx, projectId, item)
          if (isProjectQuotaBlocked(res.project)) {
            ctx.warmFrontdeskPool.closeProject(projectId)
            ctx.heartbeats.stop(projectId)
          }
          ctx.log('INFO', 'usage_report_flushed', {
            projectId,
            idempotencyKey: item.payload.idempotencyKey,
            deltaBillableTokens: res.deltaBillableTokens,
            chargedCredits: res.chargedCredits,
            quotaStatus: res.usageSummary?.quotaStatus ?? 'unknown',
          })
        } catch (err) {
          if (err instanceof BridgeHttpError && err.status === 404) {
            // Project no longer exists; drop entire stale queue for this project cleanly
            remaining.length = 0
            break
          }
          const msg = redactSecrets(
            err instanceof Error ? err.message : String(err),
            ctx.secretsToRedact,
          )
          if (err instanceof BridgeHttpError && (err.status === 400 || err.status === 422)) {
            // Permanent schema/validation rejection (poison pill): log loud ERROR & drop so
            // subsequent chunks and idle catch-up are NEVER permanently deadlocked!
            ctx.log('ERROR', 'usage_report_dropped_permanent', {
              projectId,
              status: err.status,
              code: err.code ?? 'validation_error',
              idempotencyKey: item.payload.idempotencyKey,
              error: msg.slice(0, 200),
            })
            continue
          }
          // Strict per-project FIFO: preserve current failed chunk + all subsequent chunks in
          // order and STOP so a later chunk can NEVER advance the server watermark past a failed earlier chunk!
          remaining.push(...queue.slice(i))
          ctx.log('WARN', 'usage_report_flush_retry', {
            projectId,
            idempotencyKey: item.payload.idempotencyKey,
            remainingChunks: queue.length - i,
            error: msg.slice(0, 200),
          })
          break
        }
      }

      if (remaining.length > 0) {
        ctx.dirtyUsageProjects.set(projectId, remaining)
      } else {
        ctx.dirtyUsageProjects.delete(projectId)
      }
      await persistDirtyUsageQueueUnlocked(ctx, projectId, remaining)
    })
  }
}

export async function submitUsageEntries(
  ctx: WatchDaemonContext,
  params: {
    projectId: string
    lane: WatchLane
    entries: readonly DirtyUsageReportEntry[]
    subagentRunsCount: number
    streamProfile?: CliStreamProfile
    turnBudget?: TurnEdgeBudget
    logEvent?: 'usage_reported' | 'usage_catchup_reported'
  },
): Promise<Project | null> {
  const { projectId, lane, entries, subagentRunsCount } = params
  if (entries.length === 0 || typeof ctx.client.reportUsage !== 'function') {
    return ctx.knownProjects.get(projectId) ?? null
  }
  const logEvent = params.logEvent ?? 'usage_reported'

  let latestProject: Project | null = ctx.knownProjects.get(projectId) ?? null
  let totalAppliedSteps = 0
  let totalDeltaBillableTokens = 0
  let totalChargedCredits = 0
  let allDeduplicated = true
  let latestQuotaStatus = 'unknown'
  let reportedCount = 0

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    try {
      const res = await ctx.client.reportUsage(projectId, entry.payload)
      latestProject = res.project
      ctx.knownProjects.set(projectId, res.project)
      await applyReportedUsageCursors(ctx, projectId, entry)
      if (isProjectQuotaBlocked(res.project)) {
        ctx.warmFrontdeskPool.closeProject(projectId)
        ctx.heartbeats.stop(projectId)
      }
      reportedCount += 1
      totalAppliedSteps += res.appliedSteps
      totalDeltaBillableTokens += res.deltaBillableTokens
      totalChargedCredits += res.chargedCredits
      if (!res.deduplicated) allDeduplicated = false
      latestQuotaStatus = res.usageSummary?.quotaStatus ?? latestQuotaStatus
    } catch (err) {
      if (err instanceof BridgeHttpError && err.status === 404) {
        break
      }
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        ctx.secretsToRedact,
      )
      if (err instanceof BridgeHttpError && (err.status === 400 || err.status === 422)) {
        ctx.log('ERROR', 'usage_report_dropped_permanent', {
          projectId,
          lane,
          status: err.status,
          code: err.code ?? 'validation_error',
          idempotencyKey: entry.payload.idempotencyKey,
          error: msg.slice(0, 200),
        })
        continue
      }
      await enqueueAndPersistDirtyUsageReports(ctx, projectId, entries.slice(i))
      ctx.log('WARN', 'usage_report_deferred', {
        projectId,
        lane,
        idempotencyKey: entry.payload.idempotencyKey,
        remainingChunks: entries.length - i,
        error: msg.slice(0, 200),
      })
      break
    }
  }

  if (reportedCount > 0) {
    const trafficStats = ctx.getClientTrafficStats()
    ctx.log('INFO', logEvent, {
      projectId,
      lane,
      appliedSteps: totalAppliedSteps,
      deltaBillableTokens: totalDeltaBillableTokens,
      chargedCredits: totalChargedCredits,
      quotaStatus: latestQuotaStatus,
      deduplicated: allDeduplicated,
      subagentRunsCount,
      ...(entries.length > 1 ? { chunks: reportedCount } : {}),
      ...(params.streamProfile ? { cliStreamTier: params.streamProfile.tier } : {}),
      ...(params.turnBudget ? { edgeFilteredBytesSaved: params.turnBudget.bytesSaved } : {}),
      trafficBytesIn: trafficStats.bytesIn,
      trafficBytesOut: trafficStats.bytesOut,
    })
  }

  return latestProject
}
