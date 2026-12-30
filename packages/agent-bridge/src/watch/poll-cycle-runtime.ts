// Single poll sweep orchestration across projects (usage flush/catchup, dual-lane triggers & SSE sync).
import { isProjectQuotaBlocked, type Project } from '@agentrouter-top/container-protocol'
import {
  CHAT_FIRST_ALIGNMENT_HOLD_REASON,
  isChatFirstAlignmentActive,
} from './chat-first-mode.ts'
import type { WatchDaemonContext } from './daemon-context.ts'
import { listActiveDrainingProjects } from './drain.ts'
import type { FrontdeskEvalOutcome } from './frontdesk-eval-runtime.ts'
import { ensureAgentProfileSynced, ensureCatalogLoaded } from './profile-lease-runtime.ts'
import { ensureRecipeSkillsSynced } from './recipe-skills-sync.ts'
import {
  ensureSseSubscription,
  pollPlatformRepliesOnce,
  stopSseSubscription,
} from './sse-signal-runtime.ts'
import {
  hasPendingDispatchFile,
  readStudioStatus,
  writeStudioStatusAtomic,
} from './state.ts'
import { TERMINAL_PROJECT_STATUSES, type WatchPollSummary } from './types.ts'
import {
  flushDirtyUsageReports,
  hydratePersistedPendingUsage,
} from './usage-queue-runtime.ts'
import { sweepIdleUsageCatchup } from './usage-reporting-runtime.ts'
import { maybeLaunchPendingWorker } from './worker-launch-runtime.ts'

export async function runWatchPollOnce(
  ctx: WatchDaemonContext,
  options: { waitForRuns?: boolean | 'frontdesk' },
  evaluateFrontdesk: (
    project: Project,
    nowMs: number,
    opts: { fromSse: boolean },
  ) => Promise<FrontdeskEvalOutcome>,
): Promise<WatchPollSummary> {
  const summary: WatchPollSummary = {
    projectsScanned: 0,
    triggered: [],
    workerTriggered: [],
    workerHeldChatFirst: [],
    seededIdle: [],
    skippedTerminal: [],
    skippedOtherAgent: [],
    skippedQuotaBlocked: [],
    skippedManualRelease: [],
    skippedInFlight: [],
    idle: [],
  }

  if (ctx.rt.stopping || ctx.rt.draining) {
    return summary
  }

  await ensureAgentProfileSynced(ctx)
  await ensureCatalogLoaded(ctx)
  await ensureRecipeSkillsSynced(ctx)
  const preFlushDrainingProjects = await listActiveDrainingProjects(
    ctx.config.workDir,
    ctx.processPid,
    ctx.isProcessAliveFn,
    Date.now(),
  )
  await flushDirtyUsageReports(ctx, preFlushDrainingProjects)
  if (ctx.rt.stopping || ctx.rt.draining) {
    return summary
  }
  const listStartedAt = Date.now()
  const { projects } = await ctx.client.listProjects({ limit: 100 })
  ctx.rt.lastBridgeLatencyMs = Math.max(0, Date.now() - listStartedAt)
  if (ctx.rt.lastPollError !== null) {
    ctx.rt.lastPollError = null
    ctx.storeHeartbeat?.notifyTransition('poll_recovered')
  }
  summary.projectsScanned = projects.length
  if (ctx.rt.stopping || ctx.rt.draining) {
    return summary
  }

  const nowMs = Date.now()
  const drainingOtherProjects = await listActiveDrainingProjects(
    ctx.config.workDir,
    ctx.processPid,
    ctx.isProcessAliveFn,
    nowMs,
  )
  ctx.rt.peerDrainingCache = { fetchedAt: nowMs, projectIds: drainingOtherProjects }

  const seenProjectIds = new Set<string>()
  const activeWatchableIds = new Set<string>()
  const launchedFrontdesk: Promise<void>[] = []
  const launchedWorkers: Promise<void>[] = []

  for (const project of projects) {
    seenProjectIds.add(project.id)
    ctx.knownProjects.set(project.id, project)
  }

  // Hydrate any durably persisted deferred usage reports, flush pending retries, and run
  // bounded startup/periodic idle transcript catch-up BEFORE evaluating new turns, strictly
  // skipping any project currently draining on a Blue peer.
  await hydratePersistedPendingUsage(ctx, projects, drainingOtherProjects)
  await flushDirtyUsageReports(ctx, drainingOtherProjects)
  await sweepIdleUsageCatchup(ctx, projects, drainingOtherProjects, nowMs)
  if (ctx.rt.stopping || ctx.rt.draining) {
    return summary
  }

  // Poll fallback for `platform.agent_reply` when SSE is disabled or running in `--once` mode
  if (!ctx.rt.sseEnabled || ctx.config.once) {
    await pollPlatformRepliesOnce(ctx)
  }

  for (const rawProject of projects) {
    if (ctx.rt.stopping || ctx.rt.draining) break
    const project = ctx.knownProjects.get(rawProject.id) ?? rawProject
    ctx.knownProjects.set(project.id, project)

    if (drainingOtherProjects.has(project.id)) {
      stopSseSubscription(ctx, project.id)
      summary.skippedInFlight.push(project.id)
      continue
    }

    if (TERMINAL_PROJECT_STATUSES.has(project.status)) {
      ctx.leaseManager.clearStealCooldown(project.id)
      ctx.heartbeats.stop(project.id)
      ctx.frontdeskRetryState.delete(project.id)
      ctx.workerRetryState.delete(project.id)
      stopSseSubscription(ctx, project.id)
      ctx.warmFrontdeskPool.closeProject(project.id)
      summary.skippedTerminal.push(project.id)
      continue
    }

    const stealEval = ctx.leaseManager.canAttemptLeaseSteal(project, nowMs)
    if (!stealEval.allowed) {
      ctx.leaseManager.clearStealCooldown(project.id)
      stopSseSubscription(ctx, project.id)
      summary.skippedOtherAgent.push(project.id)
      continue
    }
    if (!stealEval.isSteal) {
      ctx.leaseManager.clearStealCooldown(project.id)
    }

    // Concierge ignition guard: manual_release projects NEVER trigger unsolicited Frontdesk/Worker auto-replies
    if (project.deliveryReleaseMode === 'manual_release') {
      ctx.leaseManager.clearStealCooldown(project.id)
      ctx.heartbeats.stop(project.id)
      stopSseSubscription(ctx, project.id)
      ctx.warmFrontdeskPool.closeProject(project.id)
      ctx.log('INFO', 'skip_manual_release', {
        projectId: project.id,
        status: project.status,
        lastEventSeq: project.lastEventSeq,
      })
      summary.skippedManualRelease.push(project.id)
      continue
    }

    // Quota guard #1: skip quota-blocked projects cleanly, close warm frontdesk pool,
    // and leave `.ar-studio-dispatch.json` / `.ar-studio-dispatches/*.json` untouched so auto-unblock resumes pending work.
    if (isProjectQuotaBlocked(project)) {
      ctx.leaseManager.clearStealCooldown(project.id)
      ctx.heartbeats.stop(project.id)
      stopSseSubscription(ctx, project.id)
      ctx.warmFrontdeskPool.closeProject(project.id)
      summary.skippedQuotaBlocked.push(project.id)
      continue
    }

    // Expired dead-worker lease candidates: skip non-actionable `draft` projects and apply
    // per-project exponential cooldown backoff on idle/failed steal candidates so old expired
    // projects never storm logs or repeat disk/SSE work every 4s (instantly bypassed if
    // `lastEventSeq`, `status`, or lease metadata changes).
    if (stealEval.isSteal) {
      if (project.status === 'draft') {
        summary.idle.push(project.id)
        continue
      }
      const stealCooldown = ctx.leaseManager.checkStealCooldown(project, stealEval, nowMs)
      if (stealCooldown.inCooldown) {
        summary.idle.push(project.id)
        continue
      }
    }

    if (!stealEval.isSteal && project.status !== 'draft') {
      activeWatchableIds.add(project.id)
    }

    // In dual mode, also pick up any pending/queued `.ar-studio-dispatch.json` or `.ar-studio-dispatches/*.json` independently of Lane 1!
    // Hard execution guard: when `collaborationMode === 'chat_first'`, NEVER dispatch background Studio Workers.
    let workerTriggered = false
    if (ctx.mode === 'dual' && project.status !== 'draft') {
      if (isChatFirstAlignmentActive(project)) {
        const sandboxDir = ctx.resolveProjectSandboxDir(project.id)
        if (await hasPendingDispatchFile(sandboxDir)) {
          ctx.log('INFO', 'worker_dispatch_skipped', {
            projectId: project.id,
            reason: CHAT_FIRST_ALIGNMENT_HOLD_REASON,
            source: 'poll_cycle',
          })
          summary.workerHeldChatFirst?.push(project.id)
        }
      } else {
        const workerLaunched = await maybeLaunchPendingWorker(ctx, project, nowMs)
        if (workerLaunched) {
          workerTriggered = true
          launchedWorkers.push(...workerLaunched.promises)
          summary.workerTriggered.push(project.id)
        }
      }
    }

    // Reconcile stale remote `studioStatus: 'running'` if we own/claimed the project (or it is unclaimed)
    // and no local worker job is active and no pending dispatch exists
    if (
      (!stealEval.isSteal || workerTriggered) &&
      !ctx.rt.stopping &&
      !ctx.rt.draining &&
      project.studioStatus?.state === 'running' &&
      ctx.getProjectActiveWorkerCount(project.id) === 0
    ) {
      const sandboxDir = ctx.resolveProjectSandboxDir(project.id)
      if (!(await hasPendingDispatchFile(sandboxDir))) {
        if (ctx.rt.stopping || ctx.rt.draining) break
        await ctx.client
          .updateStudioStatus(project.id, {
            state: 'idle',
            taskType: null,
            summary: null,
            startedAt: null,
          })
          .catch(() => {})
        if (ctx.rt.stopping || ctx.rt.draining) break
        const localStatus = await readStudioStatus(sandboxDir)
        if (localStatus.state === 'running' && !ctx.rt.stopping && !ctx.rt.draining) {
          await writeStudioStatusAtomic(sandboxDir, {
            ...localStatus,
            state: 'idle',
            currentTaskType: null,
            currentTaskSummary: null,
            startedAt: null,
            updatedAt: new Date().toISOString(),
          }).catch(() => {})
        }
        ctx.log('INFO', 'studio_status_reconciled_idle', { projectId: project.id })
      }
    }

    const outcome = await evaluateFrontdesk(project, nowMs, { fromSse: false })
    if (outcome.status === 'triggered') {
      launchedFrontdesk.push(outcome.promise)
      summary.triggered.push(project.id)
    } else if (outcome.status === 'seeded_idle') {
      summary.seededIdle.push(project.id)
    } else if (outcome.status === 'in_flight') {
      summary.skippedInFlight.push(project.id)
    } else {
      summary.idle.push(project.id)
    }

    if (stealEval.isSteal) {
      const hasActionableWork = workerTriggered || outcome.status === 'triggered'
      if (hasActionableWork) {
        ctx.log('INFO', 'watch_lease_steal_candidate', {
          projectId: project.id,
          workerId: ctx.executorId,
          previousHolder: stealEval.previousHolder ?? 'unknown',
          previousLeaseExpiresAt: stealEval.previousLeaseExpiresAt ?? 'none',
        })
        if (project.status !== 'draft') {
          activeWatchableIds.add(project.id)
        }
      } else if (outcome.status === 'in_flight') {
        if (project.status !== 'draft') {
          activeWatchableIds.add(project.id)
        }
      } else {
        const frontdeskRetrying =
          (ctx.frontdeskRetryState.get(project.id)?.nextRetryAt ?? 0) > nowMs
        const workerRetrying =
          (ctx.workerRetryState.get(project.id)?.nextRetryAt ?? 0) > nowMs
        const hasActiveWorker = ctx.getProjectActiveWorkerCount(project.id) > 0
        const hasPendingWorkerDispatch =
          ctx.mode === 'dual' &&
          project.status !== 'draft' &&
          !isChatFirstAlignmentActive(project) &&
          (await hasPendingDispatchFile(ctx.resolveProjectSandboxDir(project.id)))
        const caughtUp =
          outcome.sseCursor === undefined || outcome.sseCursor >= project.lastEventSeq
        const frontdeskSaturated =
          ctx.frontdeskActiveRuns.size >= ctx.getMaxConcurrentFrontdesk()
        const shouldDeferIdleSteal =
          !ctx.rt.stopping &&
          !ctx.rt.draining &&
          !hasActiveWorker &&
          !frontdeskRetrying &&
          !workerRetrying &&
          !hasPendingWorkerDispatch &&
          (caughtUp || !frontdeskSaturated)
        if (shouldDeferIdleSteal) {
          const backoff = ctx.leaseManager.recordStealNoAction(project, stealEval, nowMs)
          if (backoff.shouldLog) {
            ctx.log('INFO', 'watch_lease_steal_deferred', {
              projectId: project.id,
              workerId: ctx.executorId,
              previousHolder: stealEval.previousHolder ?? 'unknown',
              previousLeaseExpiresAt: stealEval.previousLeaseExpiresAt ?? 'none',
              reason: 'no_actionable_work',
              lastEventSeq: project.lastEventSeq,
              cooldownMs: backoff.cooldownMs,
              attempt: backoff.attempts,
            })
          }
        }
      }
    }

    if (ctx.rt.sseEnabled && activeWatchableIds.has(project.id)) {
      const cursor = outcome.sseCursor ?? project.lastEventSeq
      ensureSseSubscription(ctx, project, cursor)
    }
  }

  if (!ctx.rt.stopping && !ctx.rt.draining) {
    ctx.leaseManager.pruneStealCooldowns(seenProjectIds)
  }

  // Tear down SSE subscriptions for projects no longer active, while preserving subscriptions
  // for projects currently executing locally (e.g. an older `main` project woken on-demand by ID).
  if (ctx.rt.sseEnabled) {
    for (const subscribedId of [...ctx.sseSubscriptions.keys()]) {
      if (
        !activeWatchableIds.has(subscribedId) &&
        !ctx.frontdeskActiveRuns.has(subscribedId) &&
        ctx.getProjectActiveWorkerCount(subscribedId) === 0
      ) {
        stopSseSubscription(ctx, subscribedId)
      }
    }
  }

  if (options.waitForRuns === 'frontdesk') {
    if (launchedFrontdesk.length > 0) {
      await Promise.allSettled(launchedFrontdesk)
    }
  } else if (options.waitForRuns === true) {
    if (launchedFrontdesk.length > 0) {
      await Promise.allSettled(launchedFrontdesk)
    }
    // Also wait for any workers launched directly or triggered by completed frontdesk turns
    const allWorkers = new Set<Promise<void>>([
      ...launchedWorkers,
      ...ctx.workerRunPromises.values(),
    ])
    if (allWorkers.size > 0) {
      await Promise.allSettled([...allWorkers])
    }
    // Drain any chained queued worker turns (e.g. if a second dispatch waited behind the first)
    while (ctx.workerRunPromises.size > 0) {
      await Promise.allSettled([...ctx.workerRunPromises.values()])
    }
  }

  return summary
}
