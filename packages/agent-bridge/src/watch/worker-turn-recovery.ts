// Lane 2 (Background Studio Worker) failure & exception recovery (dispatch requeue, error events, backoff).
import { rename, rm } from 'node:fs/promises'
import { TurnEdgeBudget, redactSecrets } from '../edge-filter.ts'
import { sanitizeSegment } from '../path-safety.ts'
import type { WatchDaemonContext, WorkerTurnParams } from './daemon-context.ts'
import {
  computeAffinityRetryDelayMs,
  isAffinityGraceConflict,
  isStaleLeaseEpochError,
  isWorkerDrainingError,
  isWorkerLowHeadroomError,
} from './handoff.ts'
import { detectRateLimit429InText } from './worker-quota-probe.ts'
import { updateWatchStateAtomic } from './profile-lease-runtime.ts'
import { recordRetryBackoff } from './runner-exec-runtime.ts'
import {
  classifyReactiveSessionFailure,
  resolveSessionAutoHandoffConfig,
  upsertArchivedSessionRecord,
  type WorkerSessionRotationContext,
} from './session-handoff.ts'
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
  type PromptSyncResult,
  type RunnerTurnResult,
} from './types.ts'

export async function settleWorkerTurnFailure(
  ctx: WatchDaemonContext,
  args: {
    params: WorkerTurnParams
    syncResult: PromptSyncResult
    result: RunnerTurnResult
    roleKey: string
    isSpecialistJob: boolean
    specialistLabel: string
    nextWorkerConversationId: string | null
    finishedAtIso: string
    targetFileId: string | undefined
    targetFilename: string | undefined
    turnBudget: TurnEdgeBudget
    workerRotation?: WorkerSessionRotationContext | null
  },
): Promise<boolean> {
  const {
    params,
    syncResult,
    result,
    roleKey,
    isSpecialistJob,
    specialistLabel,
    nextWorkerConversationId,
    finishedAtIso,
    targetFileId,
    targetFilename,
    turnBudget,
    workerRotation,
  } = args
  const { project, dispatch, dispatchId, inflightPath, requeuePath } = params

  const errorText = redactSecrets(
    result.errorMessage || result.stderrSummary || `Worker exited with code ${result.exitCode}`,
    ctx.secretsToRedact,
  )
  const rateLimitHit = detectRateLimit429InText(
    `${result.errorMessage ?? ''}\n${result.stderrSummary ?? ''}`,
  )
  if (rateLimitHit.is429) {
    await ctx.reportUpstreamRateLimit429(rateLimitHit.retryAfterMs, `worker:${project.id}`)
  }
  // Re-queue inflight dispatch if no newer dispatch superseded it so transient errors auto-retry
  const hasNewerLegacy = await hasLegacyPendingDispatchFile(syncResult.sandboxDir)
  if (requeuePath.endsWith(STUDIO_DISPATCH_FILENAME) && hasNewerLegacy) {
    await rm(inflightPath, { force: true }).catch(() => {})
  } else {
    await rename(inflightPath, requeuePath).catch(() => {})
  }

  const workerReactiveReason =
    nextWorkerConversationId && resolveSessionAutoHandoffConfig(ctx.config).enabled
      ? classifyReactiveSessionFailure(result)
      : null
  const persistedWorkerConvId = workerReactiveReason ? null : nextWorkerConversationId

  const updatedState = await updateWatchStateAtomic(
    ctx,
    project.id,
    (cur) => {
      const nextSpecialists = { ...(cur.specialistConversations ?? {}) }
      if (persistedWorkerConvId) {
        nextSpecialists[roleKey] = persistedWorkerConvId
      } else if (workerReactiveReason || workerRotation) {
        delete nextSpecialists[roleKey]
      }
      let nextArchived = cur.archivedSessions
      if (workerRotation) {
        nextArchived = upsertArchivedSessionRecord(nextArchived, {
          ...workerRotation.archivedRecord,
          replacedByConversationId: persistedWorkerConvId,
        })
      }
      if (workerReactiveReason && nextWorkerConversationId) {
        nextArchived = upsertArchivedSessionRecord(nextArchived, {
          conversationId: nextWorkerConversationId,
          replacedByConversationId: null,
          lane: 'worker',
          trigger: 'reactive',
          reason: workerReactiveReason,
          rotatedAt: finishedAtIso,
          sessionTurnCount: cur.workerTurnCount,
          sessionBytesIn: 0,
          transcriptBytes: 0,
        })
      }
      return {
        ...cur,
        workerConversationId:
          roleKey === 'default' ? persistedWorkerConvId : cur.workerConversationId,
        specialistConversations: nextSpecialists,
        ...(nextArchived ? { archivedSessions: nextArchived } : {}),
        lastWorkerRunAt: finishedAtIso,
        lastWorkerStatus: 'error',
        lastWorkerError: errorText.slice(0, 500),
      }
    },
    undefined,
    workerReactiveReason || workerRotation ? { resetWorkerRoles: [roleKey] } : undefined,
  )
  if (workerReactiveReason && nextWorkerConversationId) {
    ctx.log('INFO', 'session_auto_handoff_triggered', {
      projectId: project.id,
      lane: 'worker',
      specialistRole: roleKey,
      trigger: 'reactive',
      reason: workerReactiveReason,
      previousConversationId: nextWorkerConversationId,
    })
  }
  recordRetryBackoff(ctx.baseRetryMs, ctx.workerRetryState, project.id)

  const otherJobsRunning = (ctx.workerActiveJobs.get(project.id)?.size ?? 0) > 1
  if (isSpecialistJob) {
    const teamState = getOrInitProjectTeamState(ctx, project.id)
    const safeWave = dispatch.waveId ? sanitizeSegment(dispatch.waveId) : undefined
    teamState.specialists.set(roleKey, {
      role: roleKey,
      label: specialistLabel,
      state: 'error',
      dispatchId,
      ...(safeWave ? { waveId: safeWave } : {}),
      taskType: dispatch.taskType,
      summary: errorText.slice(0, 200),
      updatedAt: finishedAtIso,
    })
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
          status: 'error',
          ...(safeWave ? { waveId: safeWave } : {}),
          dispatchId,
          taskType: dispatch.taskType,
          summary: errorText.slice(0, 300),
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
          action: 'idle',
          targetKind: 'file',
          ...(targetFileId ? { targetId: targetFileId } : {}),
          ...(targetFilename ? { filename: targetFilename } : {}),
          ...(safeWave ? { waveId: safeWave } : {}),
          dispatchId,
          summary: errorText.slice(0, 200),
          lane: 'worker',
        },
      },
      turnBudget,
    )
  }
  if (!otherJobsRunning) {
    await writeStudioStatusAtomic(syncResult.sandboxDir, {
      ...(await readStudioStatus(syncResult.sandboxDir)),
      state: 'idle',
      currentTaskType: null,
      currentTaskSummary: null,
      startedAt: null,
      lastStatus: 'error',
      lastError: errorText.slice(0, 300),
      workerTurnCount: updatedState.workerTurnCount,
      queuedDispatch: await hasPendingDispatchFile(syncResult.sandboxDir),
      updatedAt: finishedAtIso,
    })

    await emitStructuredStudioStatus(ctx, project.id, {
      state: 'idle',
      taskType: null,
      summary: null,
      startedAt: null,
      lane: 'worker',
      budget: turnBudget,
    })
  } else {
    await emitStructuredStudioStatus(ctx, project.id, {
      state: 'running',
      lane: 'worker',
      budget: turnBudget,
    })
  }

  ctx.log('ERROR', 'worker_finish', {
    projectId: project.id,
    lane: 'worker',
    dispatchId,
    specialistRole: roleKey,
    taskType: dispatch.taskType,
    status: result.timedOut ? 'timeout' : 'error',
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    conversationId: nextWorkerConversationId ?? 'none',
    error: errorText.slice(0, 300),
  })
  ctx.rt.lastWorkerError = {
    message: errorText.slice(0, 500),
    at: Date.now(),
  }
  return false
}

export async function handleWorkerTurnException(
  ctx: WatchDaemonContext,
  args: {
    err: unknown
    params: WorkerTurnParams
    startedAt: number
    roleKey: string
    isSpecialistJob: boolean
    specialistLabel: string
    safeWave: string | undefined
    targetFileId: string | undefined
    targetFilename: string | undefined
    turnBudget: TurnEdgeBudget
  },
): Promise<boolean> {
  const {
    err,
    params,
    startedAt,
    roleKey,
    isSpecialistJob,
    specialistLabel,
    safeWave,
    targetFileId,
    targetFilename,
    turnBudget,
  } = args
  const { project, sandboxDir, dispatch, dispatchId, inflightPath, requeuePath } = params
  const durationMs = Date.now() - startedAt

  if (isAffinityGraceConflict(err) || isWorkerLowHeadroomError(err) || isWorkerDrainingError(err)) {
    const hasNewerLegacy = await hasLegacyPendingDispatchFile(sandboxDir)
    if (requeuePath.endsWith(STUDIO_DISPATCH_FILENAME) && hasNewerLegacy) {
      await rm(inflightPath, { force: true }).catch(() => {})
    } else {
      await rename(inflightPath, requeuePath).catch(() => {})
    }
    const retryAfterMs = computeAffinityRetryDelayMs(err)
    ctx.workerRetryState.set(project.id, {
      failures: 0,
      nextRetryAt: Date.now() + retryAfterMs,
    })
    ctx.log('INFO', 'worker_affinity_grace_deferred', {
      projectId: project.id,
      lane: 'worker',
      dispatchId,
      code: err.code,
      preferredExecutorId: String(err.details?.preferredExecutorId ?? err.details?.preferredWorkerId ?? ''),
      retryAfterMs,
      durationMs,
    })
    return false
  }

  if (isStaleLeaseEpochError(err)) {
    ctx.leaseManager.handleLeaseFenced(project.id, err, 'worker_exception')
    const hasNewerLegacy = await hasLegacyPendingDispatchFile(sandboxDir)
    if (requeuePath.endsWith(STUDIO_DISPATCH_FILENAME) && hasNewerLegacy) {
      await rm(inflightPath, { force: true }).catch(() => {})
    } else {
      await rename(inflightPath, requeuePath).catch(() => {})
    }
    ctx.log('WARN', 'worker_stale_lease_epoch_aborted', {
      projectId: project.id,
      lane: 'worker',
      dispatchId,
      durationMs,
    })
    return false
  }

  const rateLimitExc = detectRateLimit429InText(err instanceof Error ? err.message : String(err))
  if (rateLimitExc.is429) {
    await ctx.reportUpstreamRateLimit429(rateLimitExc.retryAfterMs, `worker_exc:${project.id}`)
  }

  const msg = redactSecrets(
    err instanceof Error ? err.message : String(err),
    ctx.secretsToRedact,
  )
  const hasNewerLegacy = await hasLegacyPendingDispatchFile(sandboxDir)
  if (requeuePath.endsWith(STUDIO_DISPATCH_FILENAME) && hasNewerLegacy) {
    await rm(inflightPath, { force: true }).catch(() => {})
  } else {
    await rename(inflightPath, requeuePath).catch(() => {})
  }
  recordRetryBackoff(ctx.baseRetryMs, ctx.workerRetryState, project.id)
  const finishedErrAtIso = new Date().toISOString()

  if (isSpecialistJob) {
    const teamState = getOrInitProjectTeamState(ctx, project.id)
    teamState.specialists.set(roleKey, {
      role: roleKey,
      label: specialistLabel,
      state: 'error',
      dispatchId,
      ...(safeWave ? { waveId: safeWave } : {}),
      taskType: dispatch.taskType,
      summary: msg.slice(0, 200),
      updatedAt: finishedErrAtIso,
    })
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
          status: 'error',
          ...(safeWave ? { waveId: safeWave } : {}),
          dispatchId,
          taskType: dispatch.taskType,
          summary: msg.slice(0, 300),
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
          action: 'idle',
          targetKind: 'file',
          ...(targetFileId ? { targetId: targetFileId } : {}),
          ...(targetFilename ? { filename: targetFilename } : {}),
          ...(safeWave ? { waveId: safeWave } : {}),
          dispatchId,
          summary: msg.slice(0, 200),
          lane: 'worker',
        },
      },
      turnBudget,
    )
  }

  const otherJobsRunning = (ctx.workerActiveJobs.get(project.id)?.size ?? 0) > 1
  if (!otherJobsRunning) {
    await writeStudioStatusAtomic(sandboxDir, {
      ...(await readStudioStatus(sandboxDir)),
      state: 'idle',
      currentTaskType: null,
      currentTaskSummary: null,
      startedAt: null,
      lastStatus: 'error',
      lastError: msg.slice(0, 300),
      queuedDispatch: await hasPendingDispatchFile(sandboxDir),
      updatedAt: finishedErrAtIso,
    }).catch(() => {})

    await emitStructuredStudioStatus(ctx, project.id, {
      state: 'idle',
      taskType: null,
      summary: null,
      startedAt: null,
      lane: 'worker',
      budget: turnBudget,
    })
  } else {
    await emitStructuredStudioStatus(ctx, project.id, {
      state: 'running',
      lane: 'worker',
      budget: turnBudget,
    })
  }

  ctx.log('ERROR', 'worker_exception', {
    projectId: project.id,
    lane: 'worker',
    dispatchId,
    durationMs,
    error: msg.slice(0, 300),
  })
  ctx.rt.lastWorkerError = {
    message: msg.slice(0, 500),
    at: Date.now(),
  }
  return false
}
