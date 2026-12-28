// Idle usage catch-up sweeps and per-turn transcript tree / subagent milestone usage reporting.
import type { CliStreamProfile, Project } from '@agentrouter-top/container-protocol'
import { TurnEdgeBudget, buildFilteredSubagentTreeEvent } from '../edge-filter.ts'
import { collectAgySubagentTreeUsage } from '../subagent-tree.ts'
import type { WatchDaemonContext } from './daemon-context.ts'
import { readWatchState, sleep } from './state.ts'
import { emitTeamworkSubagentMilestones } from './swarm-board-relay.ts'
import { createSwarmBoardSink } from './team-status-runtime.ts'
import {
  resolveTeamSpecialists,
  type CollaborationMode,
  type RunnerTurnResult,
  type WatchLane,
} from './types.ts'
import {
  DEFAULT_USAGE_CATCHUP_INTERVAL_MS,
  MAX_USAGE_CATCHUP_PROJECTS_PER_SWEEP,
  buildChunkedAgyUsagePayloads,
  collectTrackedAgyCatchupTargets,
  type DirtyUsageReportEntry,
} from './usage-metering.ts'
import { isProjectOwnedByOther, submitUsageEntries } from './usage-queue-runtime.ts'

export function isProjectBusyForUsageCatchup(
  ctx: WatchDaemonContext,
  project: Project,
  drainingOtherProjects: ReadonlySet<string>,
  nowMs: number,
): boolean {
  return (
    drainingOtherProjects.has(project.id) ||
    isProjectOwnedByOther(ctx, project, nowMs) ||
    ctx.frontdeskActiveRuns.has(project.id) ||
    ctx.frontdeskEvaluating.has(project.id) ||
    ctx.getProjectActiveWorkerCount(project.id) > 0 ||
    ctx.dirtyUsageProjects.has(project.id) ||
    ctx.usageCatchupActiveProjects.has(project.id)
  )
}

export async function sweepIdleUsageCatchup(
  ctx: WatchDaemonContext,
  projects: readonly Project[],
  drainingOtherProjects: ReadonlySet<string>,
  nowMs: number,
): Promise<void> {
  if (
    ctx.rt.stopping ||
    ctx.rt.draining ||
    ctx.config.runner !== 'agy' ||
    typeof ctx.client.reportUsage !== 'function' ||
    projects.length === 0
  ) {
    return
  }

  const fullSweepDue =
    ctx.rt.lastUsageCatchupSweepAt === 0 ||
    nowMs - ctx.rt.lastUsageCatchupSweepAt >= DEFAULT_USAGE_CATCHUP_INTERVAL_MS
  if (!fullSweepDue && ctx.usageCatchupPriorityProjects.size === 0) {
    return
  }

  const byId = new Map<string, Project>()
  for (const p of projects) byId.set(p.id, p)

  const candidates: Project[] = []
  const addedIds = new Set<string>()

  for (const pid of [...ctx.usageCatchupPriorityProjects]) {
    const proj = byId.get(pid)
    if (!proj) {
      ctx.usageCatchupPriorityProjects.delete(pid)
      continue
    }
    if (candidates.length >= MAX_USAGE_CATCHUP_PROJECTS_PER_SWEEP) break
    candidates.push(proj)
    addedIds.add(pid)
  }

  if (fullSweepDue) {
    const total = projects.length
    const start = total > 0 ? ctx.rt.usageCatchupCursorIndex % total : 0
    let scanned = 0
    while (scanned < total && candidates.length < MAX_USAGE_CATCHUP_PROJECTS_PER_SWEEP) {
      const proj = projects[(start + scanned) % total]!
      scanned += 1
      if (!addedIds.has(proj.id)) {
        candidates.push(proj)
        addedIds.add(proj.id)
      }
    }
    ctx.rt.usageCatchupCursorIndex = total > 0 ? (start + scanned) % total : 0
    ctx.rt.lastUsageCatchupSweepAt = nowMs
  }

  for (const project of candidates) {
    if (ctx.rt.stopping || ctx.rt.draining) break
    if (isProjectBusyForUsageCatchup(ctx, project, drainingOtherProjects, nowMs)) {
      continue
    }

    ctx.usageCatchupActiveProjects.add(project.id)
    try {
      const state = await readWatchState(
        ctx.config.workDir,
        project.id,
        ctx.getSandboxOptions(),
      )
      if (!state || Object.keys(state.transcriptCursors).length === 0) {
        ctx.usageCatchupPriorityProjects.delete(project.id)
        continue
      }

      const targets = collectTrackedAgyCatchupTargets(state, ctx.mode)
      if (targets.length === 0) {
        ctx.usageCatchupPriorityProjects.delete(project.id)
        continue
      }

      const visitedInSweep = new Set<string>()
      let anyRunningBillable = false

      for (const target of targets) {
        if (ctx.rt.stopping || ctx.rt.draining) break
        if (visitedInSweep.has(target.conversationId)) continue
        if (
          ctx.frontdeskActiveRuns.has(project.id) ||
          ctx.frontdeskEvaluating.has(project.id) ||
          ctx.getProjectActiveWorkerCount(project.id) > 0 ||
          ctx.dirtyUsageProjects.has(project.id)
        ) {
          break
        }

        const latestState = await readWatchState(
          ctx.config.workDir,
          project.id,
          ctx.getSandboxOptions(),
        )
        const latestCursors = latestState?.transcriptCursors ?? state.transcriptCursors
        const treeResult = await collectAgySubagentTreeUsage({
          projectId: project.id,
          rootConversationId: target.conversationId,
          cursors: latestCursors,
          retryDelaysMs: [0],
          rootRole: target.role,
        })
        for (const node of treeResult.treeSnapshot.nodes) {
          visitedInSweep.add(node.conversationId)
        }
        if (treeResult.hasRunningBillableStep) {
          anyRunningBillable = true
        }
        if (!treeResult.foundRootFile || treeResult.conversationSteps.length === 0) {
          continue
        }

        const chunks = buildChunkedAgyUsagePayloads({
          projectId: project.id,
          rootConversationId: target.conversationId,
          lane: target.lane,
          turnCount: 0,
          metadata: { source: 'usage_catchup' },
          treeResult,
        })
        if (chunks.length === 0) continue

        // Re-check live activity guards right before submitting catch-up chunks
        if (
          ctx.rt.stopping ||
          ctx.rt.draining ||
          ctx.frontdeskActiveRuns.has(project.id) ||
          ctx.frontdeskEvaluating.has(project.id) ||
          ctx.getProjectActiveWorkerCount(project.id) > 0 ||
          ctx.dirtyUsageProjects.has(project.id)
        ) {
          break
        }

        await submitUsageEntries(ctx, {
          projectId: project.id,
          lane: target.lane ?? 'single',
          entries: chunks,
          subagentRunsCount: treeResult.subagentRunsCount,
          logEvent: 'usage_catchup_reported',
        })
      }

      if (!anyRunningBillable) {
        ctx.usageCatchupPriorityProjects.delete(project.id)
      }
    } finally {
      ctx.usageCatchupActiveProjects.delete(project.id)
      if (ctx.frontdeskPendingRecheck.delete(project.id) && !ctx.rt.stopping && !ctx.rt.draining) {
        ctx.scheduleDeferredSseWakeup(project.id)
      }
    }
  }
}

export async function reportTurnUsage(
  ctx: WatchDaemonContext,
  params: {
    projectId: string
    lane: WatchLane
    conversationId: string | null
    baselineCursor: number
    result: RunnerTurnResult
    turnKey: string
    model?: string
    streamProfile?: CliStreamProfile
    turnBudget?: TurnEdgeBudget
    role?: string
    waveId?: string
    dispatchId?: string
    collaborationMode?: CollaborationMode
  },
): Promise<Project | null> {
  const { projectId, lane, conversationId, baselineCursor, result, turnKey, model } = params
  const eventLane = lane === 'single' ? undefined : lane
  const streamProfile = params.streamProfile ?? ctx.getEffectiveCliStreamProfile()
  const turnBudget =
    params.turnBudget ?? new TurnEdgeBudget(streamProfile.maxPayloadBytesPerTurn)

  let entries: DirtyUsageReportEntry[] = []
  let subagentRunsCount = 0
  let foundRootTranscript = false

  if (ctx.config.runner === 'agy' && conversationId) {
    const currentState = await readWatchState(
      ctx.config.workDir,
      projectId,
      ctx.getSandboxOptions(),
    )
    const existingCursors: Record<string, number> = {
      ...(currentState?.transcriptCursors ?? {}),
    }
    existingCursors[conversationId] = Math.max(
      baselineCursor,
      existingCursors[conversationId] ?? -1,
    )

    const collectTree = () =>
      collectAgySubagentTreeUsage({
        projectId,
        rootConversationId: conversationId,
        cursors: existingCursors,
        retryDelaysMs: ctx.customRunnerExecutor ? [0] : undefined,
        rootRole: params.role ?? (lane === 'frontdesk' ? 'coordinator' : 'worker'),
        rootModel: model,
      })

    let treeResult = await collectTree()
    // Guard against slight OS/Windows flush delay right after warm-pool `result` frame on real `agy` runs
    if (
      !ctx.customRunnerExecutor &&
      treeResult.foundRootFile &&
      treeResult.conversationSteps.length === 0 &&
      !treeResult.hasRunningBillableStep &&
      result.exitCode === 0 &&
      !result.timedOut
    ) {
      await sleep(150)
      treeResult = await collectTree()
    }

    foundRootTranscript = treeResult.foundRootFile
    subagentRunsCount = treeResult.subagentRunsCount
    if (subagentRunsCount > 0) {
      ctx.rt.lastSubagentRunsCount = Math.max(ctx.rt.lastSubagentRunsCount, subagentRunsCount)
    }

    if (
      treeResult.hasRunningBillableStep ||
      treeResult.subagentRunsCount > 0 ||
      result.timedOut ||
      result.exitCode !== 0
    ) {
      ctx.usageCatchupPriorityProjects.add(projectId)
    }

    if (
      streamProfile.includeSubagentTree &&
      treeResult.foundRootFile &&
      treeResult.treeSnapshot.totalNodes > 0 &&
      typeof ctx.client.postEvent === 'function'
    ) {
      const prevSaved = turnBudget.bytesSaved
      const treeEvent = buildFilteredSubagentTreeEvent(
        treeResult.treeSnapshot,
        streamProfile,
        turnBudget,
        {
          ...(params.waveId ? { waveId: params.waveId } : {}),
          ...(eventLane ? { lane: eventLane } : {}),
          secrets: ctx.secretsToRedact,
        },
      )
      ctx.rt.cumulativeEdgeFilteredBytesSaved += Math.max(0, turnBudget.bytesSaved - prevSaved)
      if (treeEvent) {
        await ctx.client.postEvent(projectId, { payload: treeEvent }).catch(() => {})
      }
    }

    if (
      (params.collaborationMode ?? 'teamwork') === 'teamwork' &&
      treeResult.foundRootFile &&
      treeResult.treeSnapshot.nodes.length > 1
    ) {
      let emittedKeys = ctx.teamworkMilestoneKeys.get(projectId)
      if (!emittedKeys) {
        emittedKeys = new Set<string>()
        ctx.teamworkMilestoneKeys.set(projectId, emittedKeys)
      }
      const prevMilestoneSaved = turnBudget.bytesSaved
      await emitTeamworkSubagentMilestones({
        projectId,
        snapshot: treeResult.treeSnapshot,
        client: createSwarmBoardSink(ctx, projectId, turnBudget),
        cliStreamProfile: streamProfile,
        turnBudget,
        secrets: ctx.secretsToRedact,
        specialists: resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache),
        emittedKeys,
      }).catch(() => {})
      ctx.rt.cumulativeEdgeFilteredBytesSaved += Math.max(
        0,
        turnBudget.bytesSaved - prevMilestoneSaved,
      )
    }

    if (treeResult.foundRootFile && treeResult.conversationSteps.length > 0) {
      entries = buildChunkedAgyUsagePayloads({
        projectId,
        rootConversationId: conversationId,
        lane: eventLane,
        model,
        turnCount: 1,
        dispatchId: params.dispatchId,
        treeResult,
      })
    }
  }

  if (
    entries.length === 0 &&
    !foundRootTranscript &&
    result.usage &&
    (result.usage.inputTokens > 0 ||
      (result.usage.cacheReadTokens ?? 0) > 0 ||
      result.usage.outputTokens > 0)
  ) {
    entries = [
      {
        payload: {
          idempotencyKey: `turn:${projectId}:${lane}:${turnKey}`,
          ...(eventLane ? { lane: eventLane } : {}),
          runner: ctx.config.runner,
          model: result.usage.model ?? model,
          ...(conversationId ? { conversationId } : {}),
          turnCount: 1,
          inputTokens: result.usage.inputTokens,
          cacheReadTokens: result.usage.cacheReadTokens ?? 0,
          outputTokens: result.usage.outputTokens,
          ...(params.dispatchId ? { metadata: { dispatchId: params.dispatchId } } : {}),
        },
        conversationId,
        maxStepIndex: null,
        nextCursors: null,
        durableFallback: true,
      },
    ]
  }

  if (entries.length === 0) {
    return ctx.knownProjects.get(projectId) ?? null
  }

  // Feed estimated token burn into WorkerQuotaProbe (`soft_5h` rolling 5h estimator fallback)
  let turnTokensBurned = 0
  for (const entry of entries) {
    const p = entry.payload
    if (Array.isArray(p.conversationSteps) && p.conversationSteps.length > 0) {
      for (const conv of p.conversationSteps) {
        for (const step of conv.steps) {
          turnTokensBurned += (step.inputTokens ?? 0) + (step.outputTokens ?? 0)
        }
      }
    } else if (Array.isArray(p.steps) && p.steps.length > 0) {
      for (const step of p.steps) {
        turnTokensBurned += (step.inputTokens ?? 0) + (step.outputTokens ?? 0)
      }
    } else {
      turnTokensBurned += (p.inputTokens ?? 0) + (p.outputTokens ?? 0)
    }
  }
  if (turnTokensBurned > 0) {
    ctx.quotaProbe.recordTokenBurn(turnTokensBurned)
  }

  return submitUsageEntries(ctx, {
    projectId,
    lane,
    entries,
    subagentRunsCount,
    streamProfile,
    turnBudget,
    logEvent: 'usage_reported',
  })
}
