// Lane 2 (Worker) serialized dispatch claiming, concurrency admission, wave chaining & idle release.
import { isWorkerQuotaBlocked, type Project } from '@agentrouter-top/container-protocol'
import { sanitizeSegment } from '../path-safety.ts'
import {
  CHAT_FIRST_ALIGNMENT_HOLD_REASON,
  isChatFirstAlignmentActive,
} from './chat-first-mode.ts'
import type { WatchDaemonContext, WorkerTurnParams } from './daemon-context.ts'
import { releaseIdleLeaseIfUnused } from './profile-lease-runtime.ts'
import { isProjectDrainingOnPeer } from './sse-signal-runtime.ts'
import {
  claimQueuedStudioDispatches,
  hasPendingDispatchFile,
  listWaveManifestIds,
  readStudioStatus,
  writeStudioStatusAtomic,
} from './state.ts'
import { isQaRole } from './team-status-runtime.ts'
import { TERMINAL_PROJECT_STATUSES, isQaLoopActive } from './types.ts'
import {
  addActiveWaveJob,
  classifyWaveJobKind,
  countPendingWaveDispatches,
  removeActiveWaveJob,
} from './wave-synthesis-runtime.ts'
import {
  handleWavePhaseTransition,
  maybeEnqueueWaveAssemblerForWave,
} from './wave-transition-runtime.ts'
import { executeWorkerTurn } from './worker-turn-runtime.ts'
import { reconcileConsumedStudioNotes } from './workspace-prep-runtime.ts'

export function withWorkerLaunchLock<T>(
  ctx: WatchDaemonContext,
  fn: () => Promise<T>,
): Promise<T> {
  const next = ctx.rt.workerLaunchQueue.then(fn, fn)
  ctx.rt.workerLaunchQueue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

export async function maybeLaunchPendingWorker(
  ctx: WatchDaemonContext,
  project: Project,
  nowMs: number,
): Promise<{ promises: Promise<void>[] } | null> {
  return withWorkerLaunchLock(ctx, async () => {
    if (ctx.rt.stopping || ctx.rt.draining || ctx.mode !== 'dual') return null
    if (project.deliveryReleaseMode === 'manual_release') {
      ctx.log('INFO', 'skip_manual_release', { projectId: project.id, source: 'worker' })
      return null
    }
    if (isChatFirstAlignmentActive(project)) {
      ctx.log('INFO', 'worker_dispatch_skipped', {
        projectId: project.id,
        reason: CHAT_FIRST_ALIGNMENT_HOLD_REASON,
        source: 'worker_launch',
      })
      return null
    }
    if (isWorkerQuotaBlocked(project)) return null
    if (await isProjectDrainingOnPeer(ctx, project.id)) return null
    const sandboxDir = ctx.resolveProjectSandboxDir(project.id)

    if (!(await hasPendingDispatchFile(sandboxDir))) {
      return null
    }
    if (ctx.rt.stopping || ctx.rt.draining) return null

    const retry = ctx.workerRetryState.get(project.id)
    if (retry && nowMs < retry.nextRetryAt) {
      return null
    }

    const activeForProject = ctx.getProjectActiveWorkerCount(project.id)
    const totalActive = ctx.getTotalActiveWorkerJobs()
    const availableProjectSlots = Math.max(
      0,
      ctx.getMaxConcurrentSpecialistsPerProject() - activeForProject,
    )
    const availableGlobalSlots = Math.max(0, ctx.getMaxConcurrentWorkers() - totalActive)
    const maxToClaim = Math.min(availableProjectSlots, availableGlobalSlots)

    if (maxToClaim <= 0) {
      if (activeForProject > 0) {
        const curStatus = await readStudioStatus(sandboxDir)
        if (!curStatus.queuedDispatch) {
          await writeStudioStatusAtomic(sandboxDir, {
            ...curStatus,
            queuedDispatch: true,
            updatedAt: new Date().toISOString(),
          })
          ctx.log('INFO', 'worker_dispatch_queued', { projectId: project.id })
        }
      }
      return null
    }

    const activeJobIds = ctx.workerActiveJobs.get(project.id) ?? new Set<string>()
    const qaLoop = isQaLoopActive(ctx.rt.containerCache, ctx.rt.agentProfileCache)
    const claimedList = await claimQueuedStudioDispatches(sandboxDir, {
      maxToClaim,
      activeJobIds,
      canClaim: async (candidate, alreadyClaimed) => {
        if (!candidate.waveId) return true
        const safeWaveId = sanitizeSegment(candidate.waveId)
        const waveKey = `${project.id}:${safeWaveId}`
        const activePhaseMap = ctx.activeWaveJobs.get(waveKey)
        let activeWriters = 0
        let activeQa = 0
        if (activePhaseMap) {
          for (const phase of activePhaseMap.values()) {
            if (phase === 'writers') activeWriters += 1
            else if (phase === 'qa') activeQa += 1
          }
        }
        for (const prev of alreadyClaimed) {
          if (!prev.dispatch.waveId || sanitizeSegment(prev.dispatch.waveId) !== safeWaveId) {
            continue
          }
          const prevKind = classifyWaveJobKind(ctx, prev.dispatch)
          if (prevKind === 'writers') activeWriters += 1
          else if (prevKind === 'qa') activeQa += 1
        }
        const pending = await countPendingWaveDispatches(ctx, sandboxDir, safeWaveId)

        const isAssemble =
          candidate.taskType === 'assemble' || candidate.wavePhase === 'assemble'
        if (isAssemble) {
          return activeWriters === 0 && activeQa === 0 && pending.writers === 0 && pending.qa === 0
        }
        const isQa =
          candidate.wavePhase === 'qa' ||
          (qaLoop && candidate.taskType !== 'revise' && isQaRole(ctx, candidate.specialistRole))
        if (isQa) {
          return activeWriters === 0 && pending.writers === 0
        }
        return true
      },
    })

    if (claimedList.length === 0) {
      if (activeForProject > 0 && (await hasPendingDispatchFile(sandboxDir))) {
        const curStatus = await readStudioStatus(sandboxDir)
        if (!curStatus.queuedDispatch) {
          await writeStudioStatusAtomic(sandboxDir, {
            ...curStatus,
            queuedDispatch: true,
            updatedAt: new Date().toISOString(),
          })
          ctx.log('INFO', 'worker_dispatch_queued', { projectId: project.id })
        }
      }
      return null
    }

    const promises = claimedList.map((item) =>
      launchWorkerTurn(ctx, {
        project,
        sandboxDir,
        dispatch: item.dispatch,
        dispatchId: item.dispatchId,
        inflightPath: item.inflightPath,
        requeuePath: item.requeuePath,
      }),
    )

    return { promises }
  })
}

export function launchWorkerTurn(
  ctx: WatchDaemonContext,
  params: WorkerTurnParams,
): Promise<void> {
  const { project, dispatch, dispatchId, sandboxDir } = params
  const jobKey = `${project.id}:${dispatchId}`
  const safeWaveId =
    dispatch.waveId?.trim() && dispatch.taskType !== 'assemble'
      ? sanitizeSegment(dispatch.waveId.trim())
      : null
  const waveJobKind = classifyWaveJobKind(ctx, dispatch)
  const qaTurnStartSeq = project.lastEventSeq
  ctx.addActiveWorkerJob(project.id, dispatchId)
  if (safeWaveId) {
    addActiveWaveJob(ctx, project.id, safeWaveId, dispatchId, waveJobKind)
    if (dispatch.annotationIds?.length) {
      const waveKey = `${project.id}:${safeWaveId}`
      let set = ctx.activeWaveAnnotations.get(waveKey)
      if (!set) {
        set = new Set()
        ctx.activeWaveAnnotations.set(waveKey, set)
      }
      for (const annId of dispatch.annotationIds) {
        set.add(annId)
      }
    }
  }
  const runPromise = executeWorkerTurn(ctx, params)
    .then((ok) => ok)
    .catch(() => false)
    .then(async (ok) => {
      ctx.removeActiveWorkerJob(project.id, dispatchId)
      if (safeWaveId) {
        removeActiveWaveJob(ctx, project.id, safeWaveId, dispatchId)
      }
      ctx.workerRunPromises.delete(jobKey)

      // Trigger 2-phase QA barrier / wave assembler for this wave AND any other drained wave manifests
      if (!ctx.rt.stopping && ok) {
        const checkedWaves = new Set<string>()
        if (safeWaveId) {
          checkedWaves.add(safeWaveId)
          await handleWavePhaseTransition(
            ctx,
            project.id,
            sandboxDir,
            safeWaveId,
            dispatch,
            qaTurnStartSeq,
          )
        }
        for (const manifestWaveId of await listWaveManifestIds(sandboxDir)) {
          if (checkedWaves.has(manifestWaveId)) continue
          checkedWaves.add(manifestWaveId)
          const pending = await countPendingWaveDispatches(ctx, sandboxDir, manifestWaveId)
          if (pending.writers === 0 && pending.qa === 0) {
            await maybeEnqueueWaveAssemblerForWave(ctx, project.id, sandboxDir, manifestWaveId)
          }
        }
      }

      // Reconcile consumed mid-flight notes ONLY after the last active worker job finishes
      // AND no pending dispatch files remain on disk (including queued specialists or assemblers).
      if (
        ctx.getProjectActiveWorkerCount(project.id) === 0 &&
        !(await hasPendingDispatchFile(sandboxDir))
      ) {
        const consumedNotes = ctx.activeNotesBaseline.get(project.id)
        if (consumedNotes !== undefined) {
          ctx.activeNotesBaseline.delete(project.id)
          await reconcileConsumedStudioNotes(ctx, sandboxDir, consumedNotes, project.id)
        }
      }

      // Immediately claim & launch any follow-up, QA, rewrite, or assembler dispatch queued while this worker ran
      // BEFORE this runPromise settles so waitForIdle() / --once never observe a race gap.
      if (!ctx.rt.stopping && !ctx.rt.draining) {
        const latestProject = ctx.knownProjects.get(project.id) ?? project
        await maybeLaunchPendingWorker(ctx, latestProject, Date.now())
        // If global worker slots remain available, wake any other known projects waiting on maxConcurrentWorkers
        const maxWorkers = ctx.getMaxConcurrentWorkers()
        if (ctx.getTotalActiveWorkerJobs() < maxWorkers) {
          for (const other of ctx.knownProjects.values()) {
            if (
              ctx.rt.stopping ||
              ctx.rt.draining ||
              ctx.getTotalActiveWorkerJobs() >= maxWorkers
            ) {
              break
            }
            if (
              other.id === project.id ||
              other.status === 'draft' ||
              other.deliveryReleaseMode === 'manual_release' ||
              TERMINAL_PROJECT_STATUSES.has(other.status)
            ) {
              continue
            }
            await maybeLaunchPendingWorker(ctx, other, Date.now())
          }
        }
      }

      // Release idle hard lease silently (preserving soft affinity) once all local work on this project finishes
      await releaseIdleLeaseIfUnused(ctx, project.id, sandboxDir, {
        clearAffinity: ctx.rt.stopping || ctx.rt.draining,
      })
    })
  ctx.workerRunPromises.set(jobKey, runPromise)
  return runPromise
}
