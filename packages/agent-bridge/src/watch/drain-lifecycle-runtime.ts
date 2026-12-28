// Drain marker polling, graceful blue/green drain orchestration, and daemon shutdown cleanup.
import type { WatchDaemonContext } from './daemon-context.ts'
import {
  DEFAULT_DRAIN_MAX_WAIT_MS,
  clearDrainMarker,
  getDotDrainMarkerPath,
  getDrainMarkerPath,
  hasOtherLiveWatchOwner,
  isPerPidDrainMarkerPath,
  readMatchingDrainMarker,
  writeDrainMarker,
  type DrainMarker,
} from './drain.ts'
import { stopAllSseSubscriptions } from './sse-signal-runtime.ts'
import { sleep } from './state.ts'
import { flushDirtyUsageReports } from './usage-queue-runtime.ts'

export function startDrainMarkerPoller(
  ctx: WatchDaemonContext,
  onTriggerDrain: (options: { reason?: string; maxWaitMs?: number; markerPath?: string }) => Promise<void>,
): void {
  stopDrainMarkerPoller(ctx)
  ctx.rt.drainPollTimer = setInterval(() => {
    if (ctx.rt.stopping || ctx.rt.draining || ctx.rt.drainCheckInFlight) return
    ctx.rt.drainCheckInFlight = true
    void checkDrainMarkerOnce(ctx)
      .then((marker) => {
        if (marker && !ctx.rt.stopping && !ctx.rt.draining) {
          stopDrainMarkerPoller(ctx)
          void onTriggerDrain({
            reason: marker.reason ?? 'drain_marker',
            maxWaitMs: marker.maxWaitMs,
            markerPath: marker.markerPath,
          })
        }
      })
      .catch(() => {})
      .finally(() => {
        ctx.rt.drainCheckInFlight = false
      })
  }, ctx.drainPollIntervalMs)
  ctx.rt.drainPollTimer.unref?.()
}

export function stopDrainMarkerPoller(ctx: WatchDaemonContext): void {
  if (ctx.rt.drainPollTimer) {
    clearInterval(ctx.rt.drainPollTimer)
    ctx.rt.drainPollTimer = null
  }
}

export async function checkDrainMarkerOnce(ctx: WatchDaemonContext): Promise<DrainMarker | null> {
  if (ctx.rt.stopping || ctx.rt.draining) return null
  return readMatchingDrainMarker(ctx.config.workDir, ctx.processPid, ctx.rt.startedAtMs)
}

export async function syncDrainingMarkerSnapshot(
  ctx: WatchDaemonContext,
  reason: string,
  maxWaitMs: number,
): Promise<void> {
  const activeProjectIds = ctx.getActiveRuns()
  const perPidPath = getDrainMarkerPath(ctx.config.workDir, ctx.processPid)
  const shouldWritePerPid =
    activeProjectIds.length > 0 ||
    (ctx.rt.activeDrainMarkerPath !== null &&
      isPerPidDrainMarkerPath(ctx.rt.activeDrainMarkerPath))
  if (!shouldWritePerPid) return
  await writeDrainMarker(ctx.config.workDir, {
    targetPid: ctx.processPid,
    reason,
    maxWaitMs,
    acknowledgedAt: new Date().toISOString(),
    activeProjectIds,
  }).catch(() => {})
  if (!ctx.rt.activeDrainMarkerPath) {
    ctx.rt.activeDrainMarkerPath = perPidPath
  }
}

export async function performDrain(
  ctx: WatchDaemonContext,
  options: { reason?: string; maxWaitMs?: number; markerPath?: string } | undefined,
  callbacks: {
    stopDaemon: () => Promise<void>
    waitForShutdownCleanup: () => Promise<void>
  },
): Promise<void> {
  const startedDrainAt = Date.now()
  const reason = options?.reason?.trim() || 'manual'
  const maxWaitMs = Math.max(0, options?.maxWaitMs ?? DEFAULT_DRAIN_MAX_WAIT_MS)
  if (options?.markerPath) {
    ctx.rt.activeDrainMarkerPath = options.markerPath
  }

  stopDrainMarkerPoller(ctx)
  if (ctx.rt.workerHeartbeatTimer) {
    clearInterval(ctx.rt.workerHeartbeatTimer)
    ctx.rt.workerHeartbeatTimer = null
  }
  ctx.rt.sseEnabled = false
  stopAllSseSubscriptions(ctx)
  ctx.frontdeskPendingRecheck.clear()
  ctx.storeHeartbeat?.stop()
  ctx.warmFrontdeskPool.closeIdleSessions(new Set(ctx.frontdeskActiveRuns))

  // Wake any sleeping poll loop WITHOUT aborting stopController (so in-flight runners keep running!)
  ctx.rt.pollSleepController?.abort()

  // Drain barrier: wait briefly (up to 2s) for in-flight frontdeskEvaluating / workerLaunchQueue
  // critical sections to settle before capturing the authoritative activeProjectIds snapshot.
  await ctx.rt.workerLaunchQueue.catch(() => {})
  const evalBarrierDeadline = Date.now() + 2_000
  while (ctx.frontdeskEvaluating.size > 0 && Date.now() < evalBarrierDeadline) {
    await sleep(20)
  }

  // Immediately stop lease heartbeats AND release held leases for any project not in activeProjectIds
  // so standby Account Hosts can acquire `lease_epoch + 1` in <1s.
  const initialActiveSet = new Set(ctx.getActiveRuns())
  const idleReleaseTasks: Promise<unknown>[] = []
  for (const lease of ctx.heartbeats.list()) {
    if (!initialActiveSet.has(lease.projectId)) {
      ctx.heartbeats.stop(lease.projectId)
    }
  }
  for (const pid of [...ctx.heldLeaseProjectIds]) {
    if (!initialActiveSet.has(pid)) {
      ctx.heldLeaseProjectIds.delete(pid)
      ctx.heartbeats.stop(pid)
      if (typeof ctx.client.releaseProject === 'function') {
        idleReleaseTasks.push(
          ctx.client
            .releaseProject(pid, undefined, { clearAffinity: true, silent: true })
            .catch(() => {}),
        )
      }
    }
  }
  if (idleReleaseTasks.length > 0) {
    await Promise.allSettled(idleReleaseTasks)
  }

  const frontdeskActive = ctx.frontdeskActiveRuns.size
  const workerActive = ctx.getTotalActiveWorkerJobs()
  ctx.log('INFO', 'watch_draining', {
    pid: ctx.processPid,
    reason,
    frontdeskActive,
    workerActive,
    activeFrontdesk: frontdeskActive,
    activeWorkers: workerActive,
    maxWaitMs,
  })

  // Publish draining status & active project list immediately so peer/new Watch takes new traffic
  await syncDrainingMarkerSnapshot(ctx, reason, maxWaitMs)
  if (typeof ctx.client.sendWorkerHeartbeat === 'function') {
    await ctx.sendWorkerHeartbeatNow('draining')
  } else if (typeof ctx.client.sendExecutorHeartbeat === 'function') {
    await ctx.client
      .sendExecutorHeartbeat({
        executorId: ctx.executorId,
        activeRuns:
          ctx.mode === 'dual'
            ? ctx.frontdeskActiveRuns.size
            : ctx.frontdeskActiveRuns.size + ctx.getTotalActiveWorkerJobs(),
        maxConcurrent:
          ctx.mode === 'dual' ? ctx.getMaxConcurrentFrontdesk() : ctx.config.maxConcurrentRuns,
        status: 'draining',
        pid: ctx.processPid,
        runner: ctx.config.runner,
        bridgeVersion: '0.1.0',
      })
      .catch(() => {})
  }

  const deadlineMs = startedDrainAt + maxWaitMs
  let timedOut = false

  while (
    !ctx.rt.stopping &&
    (ctx.frontdeskRunPromises.size > 0 || ctx.workerRunPromises.size > 0)
  ) {
    const remainingMs = deadlineMs - Date.now()
    if (remainingMs <= 0) {
      timedOut = true
      break
    }
    const inFlight = [
      ...ctx.frontdeskRunPromises.values(),
      ...ctx.workerRunPromises.values(),
    ]
    await Promise.race([
      Promise.allSettled(inFlight),
      sleep(Math.min(250, remainingMs)),
    ])
    if (!ctx.rt.stopping) {
      ctx.warmFrontdeskPool.closeIdleSessions(new Set(ctx.frontdeskActiveRuns))
      const stillActive = new Set(ctx.getActiveRuns())
      for (const lease of ctx.heartbeats.list()) {
        if (!stillActive.has(lease.projectId)) {
          ctx.heartbeats.stop(lease.projectId)
        }
      }
      if (ctx.frontdeskRunPromises.size > 0 || ctx.workerRunPromises.size > 0) {
        await syncDrainingMarkerSnapshot(ctx, reason, maxWaitMs)
      }
    }
  }

  // Flush any remaining dirty usage reports BEFORE clearing per-PID drain markers so a promoted
  // Green peer waits for Blue's final `.ar-pending-usage.json` write/flush without racing!
  if (!ctx.rt.stopping) {
    await flushDirtyUsageReports(ctx).catch(() => {})
  }

  // Clear per-PID drain markers cleanly (both canonical JSON and dotfile alias; never deletes global `watch-drain.json`)
  if (ctx.rt.activeDrainMarkerPath) {
    await clearDrainMarker(ctx.rt.activeDrainMarkerPath)
  }
  await clearDrainMarker(getDrainMarkerPath(ctx.config.workDir, ctx.processPid))
  await clearDrainMarker(getDotDrainMarkerPath(ctx.config.workDir, ctx.processPid))

  if (ctx.rt.stopping) {
    await callbacks.waitForShutdownCleanup()
    return
  }

  if (timedOut && (ctx.frontdeskRunPromises.size > 0 || ctx.workerRunPromises.size > 0)) {
    ctx.log('WARN', 'watch_drain_timeout', {
      pid: ctx.processPid,
      reason,
      maxWaitMs,
      elapsedMs: Date.now() - startedDrainAt,
      frontdeskActive: ctx.frontdeskActiveRuns.size,
      workerActive: ctx.getTotalActiveWorkerJobs(),
    })
    await callbacks.stopDaemon()
    return
  }

  if (ctx.pendingHandoffUpdates.size > 0) {
    await Promise.allSettled([...ctx.pendingHandoffUpdates])
  }

  const drainedMs = Date.now() - startedDrainAt
  ctx.log('INFO', 'watch_drained', {
    pid: ctx.processPid,
    reason,
    elapsedMs: drainedMs,
    drainedMs,
  })

  ctx.rt.stopping = true
  await callbacks.waitForShutdownCleanup()
}

export async function performShutdownCleanup(
  ctx: WatchDaemonContext,
  flushLogs: () => Promise<void>,
): Promise<void> {
  stopDrainMarkerPoller(ctx)
  ctx.storeHeartbeat?.stop()
  stopAllSseSubscriptions(ctx)
  ctx.clearAllAffinityWakeups()
  for (const relay of [...ctx.activeSwarmRelays.values()]) {
    await relay.stop().catch(() => {})
  }
  ctx.activeSwarmRelays.clear()
  await ctx.warmFrontdeskPool.closeAllAndWait()
  const running = [
    ...ctx.frontdeskRunPromises.values(),
    ...ctx.workerRunPromises.values(),
  ]
  if (running.length > 0) {
    await Promise.allSettled(running)
  }
  if (ctx.pendingHandoffUpdates.size > 0) {
    await Promise.allSettled([...ctx.pendingHandoffUpdates])
  }
  // Explicitly release any still-held project leases in parallel (clearing affinity silently)
  // so standby Account Hosts take over in <1s.
  const leaseIdsToRelease = [...ctx.heldLeaseProjectIds]
  ctx.heldLeaseProjectIds.clear()
  if (leaseIdsToRelease.length > 0) {
    await Promise.allSettled(
      leaseIdsToRelease.map((pid) => {
        ctx.heartbeats.stop(pid)
        if (typeof ctx.client.releaseProject !== 'function') return Promise.resolve()
        return ctx.client
          .releaseProject(pid, undefined, { clearAffinity: true, silent: true })
          .catch(() => {})
      }),
    )
  }
  const peerActive =
    (ctx.rt.draining || ctx.rt.standbyNotPromoted) &&
    (await hasOtherLiveWatchOwner(ctx.config.workDir, ctx.processPid, ctx.isProcessAliveFn))
  if (peerActive) {
    ctx.log('INFO', 'watch_offline_heartbeat_skipped_peer_active', {
      pid: ctx.processPid,
      executorId: ctx.executorId,
    })
  } else if (typeof ctx.client.sendWorkerHeartbeat === 'function') {
    await ctx.sendWorkerHeartbeatNow('offline')
  } else if (typeof ctx.client.sendExecutorHeartbeat === 'function') {
    await ctx.client
      .sendExecutorHeartbeat({
        executorId: ctx.executorId,
        activeRuns: 0,
        maxConcurrent:
          ctx.mode === 'dual' ? ctx.getMaxConcurrentFrontdesk() : ctx.config.maxConcurrentRuns,
        status: 'offline',
        pid: ctx.processPid,
        runner: ctx.config.runner,
        bridgeVersion: '0.1.0',
      })
      .catch(() => {})
  }
  if (ctx.ownsHeartbeats) {
    ctx.heartbeats.stopAll()
  }
  ctx.log('INFO', 'watch_stopped', { pid: ctx.processPid })
  await flushLogs()
}
