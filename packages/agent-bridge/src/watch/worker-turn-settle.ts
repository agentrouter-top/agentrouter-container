// Lane 2 (Background Studio Worker) success settlement: state update, deliverable diff & status events.
import { rm } from 'node:fs/promises'
import type { CliStreamProfile } from '@agentrouter-top/container-protocol'
import type { TurnEdgeBudget } from '../edge-filter.ts'
import { sanitizeSegment } from '../path-safety.ts'
import type { WatchDaemonContext, WorkerTurnParams } from './daemon-context.ts'
import { updateWatchStateAtomic } from './profile-lease-runtime.ts'
import { sanitizeWatchCustomerSummary } from './prompt-safety.ts'
import {
  upsertArchivedSessionRecord,
  type WorkerSessionRotationContext,
} from './session-handoff.ts'
import { hasPendingDispatchFile, writeStudioStatusAtomic } from './state.ts'
import {
  emitStructuredStudioStatus,
  getOrInitProjectTeamState,
  postTeamEventGuarded,
} from './team-status-runtime.ts'
import {
  resolveTeamSpecialists,
  type PromptSyncResult,
  type RunnerTurnResult,
} from './types.ts'

export interface WorkerDeliverableFileRef {
  id: string
  filename: string
  path: string
  version?: string
  area: string
}

export interface WorkerStarterTemplateInfo {
  fileId?: string | null
  filename?: string
  versionLabel?: string
}

export async function settleWorkerTurnSuccess(
  ctx: WatchDaemonContext,
  args: {
    params: WorkerTurnParams
    syncResult: PromptSyncResult
    result: RunnerTurnResult
    roleKey: string
    isSpecialistJob: boolean
    specialistLabel: string
    safeWave: string | undefined
    notesBefore: string
    nextWorkerConversationId: string | null
    finishedAtIso: string
    targetFileId: string | undefined
    targetFilename: string | undefined
    starterInfo: WorkerStarterTemplateInfo | null
    preDeliverableFiles: readonly WorkerDeliverableFileRef[]
    streamProfile: CliStreamProfile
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
    notesBefore,
    nextWorkerConversationId,
    finishedAtIso,
    targetFileId,
    targetFilename,
    starterInfo,
    preDeliverableFiles,
    streamProfile,
    turnBudget,
    workerRotation,
  } = args
  const { project, dispatch, dispatchId, inflightPath } = params

  await rm(inflightPath, { force: true }).catch(() => {})
  ctx.workerRetryState.delete(project.id)

  // Defer `.ar-studio-notes.md` cleanup until the last concurrent worker job finishes
  if (notesBefore) {
    const prevRecorded = ctx.activeNotesBaseline.get(project.id) ?? ''
    if (notesBefore.length >= prevRecorded.length) {
      ctx.activeNotesBaseline.set(project.id, notesBefore)
    }
  }

  const updatedState = await updateWatchStateAtomic(
    ctx,
    project.id,
    (cur) => {
      const nextSpecialists = { ...(cur.specialistConversations ?? {}) }
      if (nextWorkerConversationId) {
        nextSpecialists[roleKey] = nextWorkerConversationId
      } else if (workerRotation) {
        delete nextSpecialists[roleKey]
      }
      return {
        ...cur,
        workerConversationId:
          roleKey === 'default' ? nextWorkerConversationId : cur.workerConversationId,
        specialistConversations: nextSpecialists,
        ...(workerRotation
          ? {
              archivedSessions: upsertArchivedSessionRecord(cur.archivedSessions, {
                ...workerRotation.archivedRecord,
                replacedByConversationId: nextWorkerConversationId,
              }),
            }
          : {}),
        workerTurnCount: cur.workerTurnCount + 1,
        lastWorkerRunAt: finishedAtIso,
        lastWorkerStatus: 'ok',
        lastWorkerError: null,
      }
    },
    undefined,
    workerRotation ? { resetWorkerRoles: [roleKey] } : undefined,
  )
  if (workerRotation) {
    ctx.log('INFO', 'session_auto_handoff_completed', {
      projectId: project.id,
      lane: 'worker',
      specialistRole: roleKey,
      trigger: 'proactive',
      reason: workerRotation.reason,
      previousConversationId: workerRotation.previousConversationId,
      newConversationId: nextWorkerConversationId ?? 'none',
      transcriptBytes: workerRotation.metrics.transcriptBytes,
      lastContextTokens: workerRotation.metrics.lastContextTokens,
      idleMs: workerRotation.metrics.idleMs,
    })
  }

  const queued = await hasPendingDispatchFile(syncResult.sandboxDir)
  const otherJobsRunning = (ctx.workerActiveJobs.get(project.id)?.size ?? 0) > 1
  const completionSummary = `${dispatch.taskType}: ${dispatch.summary}`.slice(0, 400)
  const roster = resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache)
  const cleanCompletionText =
    sanitizeWatchCustomerSummary(dispatch.summary, specialistLabel, roster) || '已完成处理'
  const safeWave = dispatch.waveId ? sanitizeSegment(dispatch.waveId) : undefined

  if (isSpecialistJob) {
    const teamState = getOrInitProjectTeamState(ctx, project.id)
    teamState.completedJobs += 1
    teamState.specialists.set(roleKey, {
      role: roleKey,
      label: specialistLabel,
      state: 'done',
      dispatchId,
      ...(safeWave ? { waveId: safeWave } : {}),
      taskType: dispatch.taskType,
      summary: cleanCompletionText.slice(0, 300),
      updatedAt: finishedAtIso,
    })
    if (dispatch.taskType === 'assemble' && !queued && !otherJobsRunning) {
      teamState.phase = 'completed'
    }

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
          status: 'done',
          ...(safeWave ? { waveId: safeWave } : {}),
          dispatchId,
          taskType: dispatch.taskType,
          ...(dispatch.targetScope ? { targetScope: dispatch.targetScope } : {}),
          summary: `${specialistLabel} 已完成：${cleanCompletionText.slice(0, 220)}`,
          progress: 100,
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
          summary: `${specialistLabel} 已完成`,
          lane: 'worker',
        },
      },
      turnBudget,
    )

    // After assemble completes, detect new/updated deliverable files and emit file_updated + canvas_activity(diff_ready)
    if (dispatch.taskType === 'assemble' && typeof ctx.client.getSandbox === 'function') {
      try {
        const postSb = await ctx.client.getSandbox(project.id)
        const preIds = new Set(preDeliverableFiles.map((f) => f.id))
        const newDeliverables = postSb.files.filter(
          (f) => f.area === 'deliverables' && !preIds.has(f.id),
        )
        for (const nf of newDeliverables) {
          const stem = nf.filename.replace(/\.[^.]+$/, '')
          const prior =
            preDeliverableFiles.find((p) => p.filename === nf.filename) ??
            preDeliverableFiles.find((p) => p.filename.replace(/\.[^.]+$/, '') === stem) ??
            (starterInfo?.fileId
              ? {
                  id: starterInfo.fileId,
                  version: starterInfo.versionLabel,
                }
              : undefined)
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
                kind: 'file_updated',
                fileId: nf.id,
                filename: nf.filename,
                area: 'deliverables',
                ...(nf.version ? { version: nf.version } : {}),
                ...(prior ? { previousFileId: prior.id } : {}),
                ...(prior?.version ? { previousVersion: prior.version } : {}),
                agentRole: roleKey,
                agentLabel: specialistLabel,
                summary: `已更新交付物 ${nf.filename}`,
                ...(safeWave ? { waveId: safeWave } : {}),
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
                action: 'diff_ready',
                targetKind: 'file',
                targetId: nf.id,
                filename: nf.filename,
                ...(safeWave ? { waveId: safeWave } : {}),
                dispatchId,
                summary: `${nf.filename} 已生成新版对比`,
                lane: 'worker',
              },
            },
            turnBudget,
          )
        }
      } catch {
        // non-fatal
      }
    }
  }

  if (!otherJobsRunning) {
    await writeStudioStatusAtomic(syncResult.sandboxDir, {
      state: 'idle',
      currentTaskType: null,
      currentTaskSummary: null,
      startedAt: null,
      lastCompletedSummary: completionSummary,
      lastCompletedAt: finishedAtIso,
      lastStatus: 'ok',
      lastError: null,
      workerTurnCount: updatedState.workerTurnCount,
      queuedDispatch: queued,
      updatedAt: finishedAtIso,
    })

    await emitStructuredStudioStatus(ctx, project.id, {
      state: 'idle',
      taskType: null,
      summary: completionSummary,
      startedAt: null,
      lane: 'worker',
      budget: turnBudget,
    })
  } else {
    await emitStructuredStudioStatus(ctx, project.id, {
      state: 'running',
      taskType: dispatch.taskType,
      summary: dispatch.summary,
      lane: 'worker',
      budget: turnBudget,
    })
  }

  const trafficStats = ctx.getClientTrafficStats()
  ctx.log('INFO', 'worker_finish', {
    projectId: project.id,
    lane: 'worker',
    dispatchId,
    specialistRole: roleKey,
    taskType: dispatch.taskType,
    status: 'ok',
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    conversationId: nextWorkerConversationId ?? 'none',
    workerTurnCount: updatedState.workerTurnCount,
    queuedNext: queued,
    cliStreamTier: streamProfile.tier,
    edgeFilteredBytesSaved: turnBudget.bytesSaved,
    trafficBytesIn: trafficStats.bytesIn,
    trafficBytesOut: trafficStats.bytesOut,
    subagentRunsCount: ctx.rt.lastSubagentRunsCount,
  })
  if (ctx.rt.lastWorkerError !== null) {
    ctx.rt.lastWorkerError = null
  }
  return true
}
