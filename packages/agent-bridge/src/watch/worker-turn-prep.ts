// Lane 2 (Worker) quota/dual-pool admission guard and pre-turn specialist activity emitters.
import { rename, rm } from 'node:fs/promises'
import {
  isProjectQuotaBlocked,
  isWorkerQuotaBlocked,
  type Project,
  type SpecialistActivityStatus,
} from '@agentrouter-top/container-protocol'
import type { TurnEdgeBudget } from '../edge-filter.ts'
import { sanitizeSegment } from '../path-safety.ts'
import {
  CHAT_FIRST_ALIGNMENT_HOLD_REASON,
  isChatFirstAlignmentActive,
} from './chat-first-mode.ts'
import type { WatchDaemonContext, WorkerTurnParams } from './daemon-context.ts'
import { sanitizeWatchCustomerSummary } from './prompt-safety.ts'
import {
  hasLegacyPendingDispatchFile,
  hasPendingDispatchFile,
  readStudioStatus,
  writeStudioStatusAtomic,
} from './state.ts'
import {
  emitStructuredStudioStatus,
  getOrInitProjectTeamState,
  postTeamEventGuarded,
} from './team-status-runtime.ts'
import {
  STUDIO_DISPATCH_FILENAME,
  resolveTeamSpecialists,
  type PromptSyncResult,
} from './types.ts'
import type { WorkerStarterTemplateInfo } from './worker-turn-settle.ts'

export async function acquireWorkerTurnAdmission(
  ctx: WatchDaemonContext,
  args: {
    params: WorkerTurnParams
    claimedProject: Project
    roleKey: string
    safeWave: string | undefined
    turnBudget: TurnEdgeBudget
  },
): Promise<{ admitted: boolean; acquiredWorkerLease: boolean }> {
  const { params, claimedProject, roleKey, safeWave, turnBudget } = args
  const { project, sandboxDir, dispatch, dispatchId, inflightPath, requeuePath } = params

  // Chat-First (95% Alignment Mode) defense-in-depth admission guard:
  // If project entered `chat_first` before/during claim, requeue dispatch cleanly and abort execution!
  if (isChatFirstAlignmentActive(claimedProject)) {
    const hasNewer = await hasLegacyPendingDispatchFile(sandboxDir)
    if (requeuePath.endsWith(STUDIO_DISPATCH_FILENAME) && hasNewer) {
      await rm(inflightPath, { force: true }).catch(() => {})
    } else {
      await rename(inflightPath, requeuePath).catch(() => {})
    }
    ctx.log('INFO', 'worker_dispatch_skipped', {
      projectId: project.id,
      dispatchId,
      taskType: dispatch.taskType,
      reason: CHAT_FIRST_ALIGNMENT_HOLD_REASON,
      source: 'worker_turn_admission',
    })
    return { admitted: false, acquiredWorkerLease: false }
  }

  // Quota guard #5a: full project block check in worker — preserve dispatch for auto-unblock!
  if (isProjectQuotaBlocked(claimedProject)) {
    const hasNewer = await hasLegacyPendingDispatchFile(sandboxDir)
    if (requeuePath.endsWith(STUDIO_DISPATCH_FILENAME) && hasNewer) {
      await rm(inflightPath, { force: true }).catch(() => {})
    } else {
      await rename(inflightPath, requeuePath).catch(() => {})
    }
    ctx.heartbeats.stop(project.id)
    ctx.warmFrontdeskPool.closeProject(project.id)
    ctx.log('INFO', 'worker_aborted_quota_blocked', {
      projectId: project.id,
      dispatchId,
      taskType: dispatch.taskType,
      quotaStatus: claimedProject.usageSummary?.quotaStatus ?? 'blocked',
    })
    return { admitted: false, acquiredWorkerLease: false }
  }

  // Quota guard #5b: Dual-Pool worker soft-lease admission (guards writers, QA, rewrite & wave assemble!)
  let acquiredWorkerLease = false
  let reserveBlockedReason: string | null = isWorkerQuotaBlocked(claimedProject)
    ? 'frontdesk_reserve_protected'
    : null
  let deniedLaneQuota = claimedProject.usageSummary?.laneQuota ?? null
  if (!reserveBlockedReason && typeof ctx.client.acquireWorkerLease === 'function') {
    const leaseRes = await ctx.client.acquireWorkerLease(project.id, {
      dispatchId,
      lane: 'worker',
      ...(safeWave ? { waveId: safeWave } : {}),
      specialistRole: roleKey,
      taskType: dispatch.taskType,
    })
    if (!leaseRes.admitted) {
      reserveBlockedReason = leaseRes.reason
      if (leaseRes.laneQuota) deniedLaneQuota = leaseRes.laneQuota
    } else if (!leaseRes.legacyFallback) {
      acquiredWorkerLease = true
    }
  }
  if (reserveBlockedReason) {
    // Persist reserve_only into knownProjects so runPromise.finally does NOT spin-loop re-claiming!
    const curKnown = ctx.knownProjects.get(project.id) ?? claimedProject
    if (curKnown.usageSummary) {
      ctx.knownProjects.set(project.id, {
        ...curKnown,
        usageSummary: {
          ...curKnown.usageSummary,
          workerQuotaState: 'reserve_only',
          ...(deniedLaneQuota
            ? { laneQuota: { ...deniedLaneQuota, workerQuotaState: 'reserve_only' } }
            : curKnown.usageSummary.laneQuota
              ? {
                  laneQuota: {
                    ...curKnown.usageSummary.laneQuota,
                    workerQuotaState: 'reserve_only',
                  },
                }
              : {}),
        },
      })
    }
    const hasNewer = await hasLegacyPendingDispatchFile(sandboxDir)
    if (requeuePath.endsWith(STUDIO_DISPATCH_FILENAME) && hasNewer) {
      await rm(inflightPath, { force: true }).catch(() => {})
    } else {
      await rename(inflightPath, requeuePath).catch(() => {})
    }
    const otherJobsRunning = (ctx.workerActiveJobs.get(project.id)?.size ?? 0) > 1
    if (!otherJobsRunning) {
      const pausedSummary = '专才推进已暂停，主顾问对话持续可用'
      await writeStudioStatusAtomic(sandboxDir, {
        ...(await readStudioStatus(sandboxDir)),
        state: 'idle',
        currentTaskType: null,
        currentTaskSummary: null,
        startedAt: null,
        queuedDispatch: true,
        updatedAt: new Date().toISOString(),
      }).catch(() => {})
      await emitStructuredStudioStatus(ctx, project.id, {
        state: 'idle',
        taskType: null,
        summary: pausedSummary,
        startedAt: null,
        lane: 'worker',
        budget: turnBudget,
      })
    }
    ctx.log('INFO', 'worker_paused_frontdesk_reserve', {
      projectId: project.id,
      dispatchId,
      taskType: dispatch.taskType,
      reason: reserveBlockedReason,
    })
    return { admitted: false, acquiredWorkerLease: false }
  }

  return { admitted: true, acquiredWorkerLease }
}

export async function emitWorkerStartStatusAndActivity(
  ctx: WatchDaemonContext,
  args: {
    params: WorkerTurnParams
    syncResult: PromptSyncResult
    startedAtIso: string
    roleKey: string
    isSpecialistJob: boolean
    specialistLabel: string
    specialistStatus: SpecialistActivityStatus
    safeWave: string | undefined
    starterInfo: WorkerStarterTemplateInfo | null
    targetFileId: string | undefined
    targetFilename: string | undefined
    turnBudget: TurnEdgeBudget
  },
): Promise<void> {
  const {
    params,
    syncResult,
    startedAtIso,
    roleKey,
    isSpecialistJob,
    specialistLabel,
    specialistStatus,
    safeWave,
    starterInfo,
    targetFileId,
    targetFilename,
    turnBudget,
  } = args
  const { project, dispatch, dispatchId } = params

  const prevStatus = await readStudioStatus(syncResult.sandboxDir)
  await writeStudioStatusAtomic(syncResult.sandboxDir, {
    ...prevStatus,
    state: 'running',
    currentTaskType: dispatch.taskType,
    currentTaskSummary: dispatch.summary,
    startedAt: startedAtIso,
    queuedDispatch: await hasPendingDispatchFile(syncResult.sandboxDir),
    updatedAt: startedAtIso,
  })

  const roster = resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache)
  const cleanDispatchSummary =
    sanitizeWatchCustomerSummary(dispatch.summary, specialistLabel, roster) || '正在协同处理中'

  if (isSpecialistJob) {
    const teamState = getOrInitProjectTeamState(ctx, project.id)
    if (dispatch.waveId) {
      teamState.waveId = sanitizeSegment(dispatch.waveId)
    }
    teamState.phase =
      dispatch.taskType === 'assemble'
        ? 'assembling'
        : specialistStatus === 'reviewing'
          ? 'qa_review'
          : specialistStatus === 'revising'
            ? 'rewriting'
            : 'executing'
    teamState.summary = cleanDispatchSummary.slice(0, 400)
    if (!teamState.startedAt) teamState.startedAt = startedAtIso
    teamState.specialists.set(roleKey, {
      role: roleKey,
      label: specialistLabel,
      state: specialistStatus,
      dispatchId,
      ...(dispatch.waveId ? { waveId: sanitizeSegment(dispatch.waveId) } : {}),
      taskType: dispatch.taskType,
      ...(starterInfo?.fileId ? { targetFileId: starterInfo.fileId } : {}),
      ...(dispatch.annotationIds?.length ? { annotationIds: dispatch.annotationIds } : {}),
      summary: cleanDispatchSummary.slice(0, 300),
      ...(dispatch.challengeRound ? { round: dispatch.challengeRound } : {}),
      updatedAt: startedAtIso,
    })
  }

  await emitStructuredStudioStatus(ctx, project.id, {
    state: 'running',
    taskType: dispatch.taskType,
    summary: cleanDispatchSummary,
    startedAt: startedAtIso,
    lane: 'worker',
    budget: turnBudget,
  })

  if (isSpecialistJob) {
    await postTeamEventGuarded(
      ctx,
      project.id,
      {
        actor: {
          name: specialistLabel,
          agentRole: roleKey,
          agentLabel: specialistLabel,
          ...(safeWave ? { waveId: safeWave } : {}),
          dispatchId,
        },
        payload: {
          kind: 'team_activity',
          agentRole: roleKey,
          agentLabel: specialistLabel,
          status: specialistStatus,
          ...(safeWave ? { waveId: safeWave } : {}),
          dispatchId,
          taskType: dispatch.taskType,
          ...(dispatch.targetScope ? { targetScope: dispatch.targetScope } : {}),
          ...(starterInfo?.fileId ? { targetFileId: starterInfo.fileId } : {}),
          ...(dispatch.annotationIds?.length ? { annotationIds: dispatch.annotationIds } : {}),
          summary: `${specialistLabel}：${cleanDispatchSummary.slice(0, 240)}`,
          lane: 'worker',
        },
      },
      turnBudget,
    )

    await postTeamEventGuarded(
      ctx,
      project.id,
      {
        actor: {
          name: specialistLabel,
          agentRole: roleKey,
          agentLabel: specialistLabel,
          ...(safeWave ? { waveId: safeWave } : {}),
          dispatchId,
        },
        payload: {
          kind: 'canvas_activity',
          agentRole: roleKey,
          agentLabel: specialistLabel,
          action: specialistStatus === 'reviewing' ? 'reviewing' : 'editing',
          targetKind: 'file',
          ...(targetFileId ? { targetId: targetFileId } : {}),
          ...(targetFilename ? { filename: targetFilename } : {}),
          ...(dispatch.annotationIds?.length ? { annotationIds: dispatch.annotationIds } : {}),
          ...(safeWave ? { waveId: safeWave } : {}),
          dispatchId,
          summary: cleanDispatchSummary.slice(0, 200),
          lane: 'worker',
        },
      },
      turnBudget,
    )

    // Best-effort mark linked annotations as in_progress when specialist begins work
    if (dispatch.annotationIds?.length && typeof ctx.client.updateAnnotation === 'function') {
      for (const annId of dispatch.annotationIds) {
        await ctx.client
          .updateAnnotation(project.id, annId, {
            status: 'in_progress',
            specialistRole: roleKey,
          })
          .catch(() => {})
      }
    }
  }
}
