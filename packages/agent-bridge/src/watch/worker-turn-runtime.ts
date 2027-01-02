// Lane 2 (Background Studio Worker) turn orchestrator: claim, prompt, live relay, runner & settlement.
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  HandoffContextResponse,
  SpecialistActivityStatus,
} from '@agentrouter-top/container-protocol'
import { TurnEdgeBudget } from '../edge-filter.ts'
import { sanitizeSegment } from '../path-safety.ts'
import { writeCoordRoleMarker } from '../sidecar/coord-discipline.ts'
import type { WatchDaemonContext, WorkerTurnParams } from './daemon-context.ts'
import { evaluateWatchRuntimeEntitlement } from './entitlements-effort.ts'
import { loadCustomInstructions, updateWatchStateAtomic } from './profile-lease-runtime.ts'
import { buildWorkerPrompt } from './prompt-builders.ts'
import { resolveLaneModel } from './runner-command.ts'
import { invokeRunnerWithTimeout } from './runner-exec-runtime.ts'
import {
  buildFallbackSpaceManifest,
  evaluateWorkerProactiveSessionRotation,
  upsertArchivedSessionRecord,
  type WorkerSessionRotationContext,
} from './session-handoff.ts'
import { readStudioNotes, readWatchState } from './state.ts'
import { LiveTurnActivityRelay, type SwarmBoardRelay } from './swarm-board-relay.ts'
import {
  createSwarmBoardSink,
  detachSwarmBoardRelaysForTurn,
  ensureSwarmBoardRelayAttached,
  getSpecialistLabel,
} from './team-status-runtime.ts'
import {
  WORKER_PROMPT_FILENAME,
  extractStarterTemplateInfo,
  hasConfiguredAgentProfile,
  resolveTeamSpecialists,
  type CollaborationMode,
  type RunnerTurnResult,
} from './types.ts'
import {
  ensureTrackedTranscriptCursor,
  snapshotBaselineTranscriptCursorIfNeeded,
} from './usage-queue-runtime.ts'
import { reportTurnUsage } from './usage-reporting-runtime.ts'
import { classifyWaveJobKind } from './wave-synthesis-runtime.ts'
import {
  acquireWorkerTurnAdmission,
  emitWorkerStartStatusAndActivity,
} from './worker-turn-prep.ts'
import {
  handleWorkerTurnException,
  settleWorkerTurnFailure,
} from './worker-turn-recovery.ts'
import {
  settleWorkerTurnSuccess,
  type WorkerDeliverableFileRef,
} from './worker-turn-settle.ts'
import { buildKnownFileNameMap, prepareTurnWorkspace } from './workspace-prep-runtime.ts'

export async function executeWorkerTurn(
  ctx: WatchDaemonContext,
  params: WorkerTurnParams,
): Promise<boolean> {
  const { project, dispatch, dispatchId } = params
  const startedAt = Date.now()
  const startedAtIso = new Date(startedAt).toISOString()
  const roleKey = dispatch.specialistRole?.trim() || 'default'
  const isSpecialistJob =
    Boolean(dispatch.specialistRole) ||
    Boolean(dispatch.waveId) ||
    hasConfiguredAgentProfile(ctx.rt.containerCache, ctx.rt.agentProfileCache)
  const specialistLabel = getSpecialistLabel(ctx, roleKey)
  const safeWave = dispatch.waveId ? sanitizeSegment(dispatch.waveId) : undefined
  const starterInfo = extractStarterTemplateInfo(project)
  let targetFileId: string | undefined = starterInfo?.fileId ?? undefined
  let targetFilename: string | undefined = starterInfo?.filename

  const streamProfile = ctx.getEffectiveCliStreamProfile()
  const turnBudget = new TurnEdgeBudget(streamProfile.maxPayloadBytesPerTurn)
  const rawWorkerCollaborationMode: CollaborationMode = dispatch.collaborationMode ?? 'teamwork'
  let collaborationMode: CollaborationMode = rawWorkerCollaborationMode
  const workerSwarmRelays: SwarmBoardRelay[] = []
  ctx.activeTurnBudgets.set(project.id, turnBudget)
  ctx.activeTurnBudgets.set(`${project.id}:worker`, turnBudget)

  let workerTurnTempDir: string | null = null
  let acquiredWorkerLease = false
  try {
    // 1. Ensure active project lease & heartbeat while background studio works
    const claimed = await ctx.leaseManager.claimProjectLease(project, ctx.config.leaseTtlSeconds)
    ctx.knownProjects.set(project.id, claimed.project)

    const admission = await acquireWorkerTurnAdmission(ctx, {
      params,
      claimedProject: claimed.project,
      roleKey,
      safeWave,
      turnBudget,
    })
    acquiredWorkerLease = admission.acquiredWorkerLease
    if (!admission.admitted) {
      return false
    }
    ctx.leaseManager.startLeaseRenewal(
      project.id,
      claimed.leaseTtlSeconds,
      claimed.leaseExpiresAt,
      claimed.leaseEpoch,
    )

    // 2. Prepare Cloud-First workspace manifest (zero full-dir disk sync in cloud_mcp mode!)
    const sandboxOpts = ctx.getSandboxOptions()
    const preparedWorker = await prepareTurnWorkspace(ctx, project.id)
    const syncResult = preparedWorker.syncResult
    workerTurnTempDir = preparedWorker.turnTempDir

    // 3. Read specialist conversation state + snapshot any mid-flight customer notes
    const watchState = await readWatchState(ctx.config.workDir, project.id, sandboxOpts)
    let specialistConversationId =
      watchState?.specialistConversations?.[roleKey] ??
      (roleKey === 'default' ? (watchState?.workerConversationId ?? null) : null)
    let workerRotation: WorkerSessionRotationContext | null = null
    let workerHandoffContext: HandoffContextResponse | null = null

    if (specialistConversationId) {
      const workerEval = await evaluateWorkerProactiveSessionRotation({
        config: ctx.config,
        state: watchState,
        currentConversationId: specialistConversationId,
      })
      if (workerEval.shouldRotate && workerEval.reason) {
        const prevWorkerConvId = specialistConversationId
        const rotatedAt = new Date().toISOString()
        const archivedRecord = {
          conversationId: prevWorkerConvId,
          replacedByConversationId: null,
          lane: 'worker' as const,
          trigger: 'proactive' as const,
          reason: workerEval.reason,
          rotatedAt,
          sessionTurnCount: workerEval.metrics.sessionTurnCount,
          sessionBytesIn: 0,
          transcriptBytes: workerEval.metrics.transcriptBytes,
          ...(workerEval.metrics.lastContextTokens > 0
            ? { lastContextTokens: workerEval.metrics.lastContextTokens }
            : {}),
          ...(workerEval.metrics.idleMs > 0 ? { idleMs: workerEval.metrics.idleMs } : {}),
        }
        workerRotation = {
          previousConversationId: prevWorkerConvId,
          roleKey,
          reason: workerEval.reason,
          rotatedAt,
          archivedRecord,
          metrics: workerEval.metrics,
        }
        specialistConversationId = null
        await updateWatchStateAtomic(
          ctx,
          project.id,
          (cur) => {
            const nextSpecialists = { ...(cur.specialistConversations ?? {}) }
            delete nextSpecialists[roleKey]
            return {
              ...cur,
              workerConversationId: roleKey === 'default' ? null : cur.workerConversationId,
              specialistConversations: nextSpecialists,
              archivedSessions: upsertArchivedSessionRecord(cur.archivedSessions, archivedRecord),
            }
          },
          undefined,
          { resetWorkerRoles: [roleKey] },
        )
        ctx.log('INFO', 'session_auto_handoff_triggered', {
          projectId: project.id,
          lane: 'worker',
          specialistRole: roleKey,
          trigger: 'proactive',
          reason: workerEval.reason,
          previousConversationId: prevWorkerConvId,
          transcriptBytes: workerEval.metrics.transcriptBytes,
          lastContextTokens: workerEval.metrics.lastContextTokens,
          idleMs: workerEval.metrics.idleMs,
        })
      }
    }

    if (!specialistConversationId && (workerRotation || claimed.project.handoffSummary)) {
      const serverHandoff =
        typeof ctx.client.getHandoffContext === 'function'
          ? await ctx.client.getHandoffContext(project.id).catch(() => null)
          : null
      const fallbackManifest = buildFallbackSpaceManifest(syncResult)
      if (serverHandoff) {
        workerHandoffContext = {
          ...serverHandoff,
          spaceManifest:
            serverHandoff.spaceManifest.length > 0 ? serverHandoff.spaceManifest : fallbackManifest,
        }
      } else if (claimed.project.handoffSummary || fallbackManifest.length > 0) {
        workerHandoffContext = {
          projectId: project.id,
          sessionEpoch: claimed.project.sessionEpoch ?? 1,
          preferredExecutorId: claimed.project.preferredExecutorId ?? ctx.executorId,
          handoffSummary: claimed.project.handoffSummary ?? null,
          handoffSummarySeq: claimed.project.handoffSummarySeq ?? 0,
          recentTurns: [],
          spaceManifest: fallbackManifest,
          unresolvedAnnotations: [],
        }
      }
    }
    const notesBefore = await readStudioNotes(syncResult.sandboxDir)

    const waveJobKind = classifyWaveJobKind(ctx, dispatch)
    const specialistStatus: SpecialistActivityStatus =
      waveJobKind === 'qa'
        ? 'reviewing'
        : dispatch.wavePhase === 'rewrite' || (dispatch.challengeRound ?? 0) > 0
          ? 'revising'
          : 'working'
    const claimedStarterInfo = extractStarterTemplateInfo(claimed.project)
    targetFileId =
      claimedStarterInfo?.fileId ??
      syncResult.downloaded[0]?.fileId ??
      syncResult.skipped[0]?.fileId
    targetFilename =
      claimedStarterInfo?.filename ?? syncResult.downloaded[0]?.remotePath?.split('/').pop()

    // Snapshot existing deliverables before running assemble so we can emit file_updated with previousFileId
    let preDeliverableFiles: WorkerDeliverableFileRef[] = []
    if (dispatch.taskType === 'assemble' && typeof ctx.client.getSandbox === 'function') {
      try {
        const sb = await ctx.client.getSandbox(project.id)
        preDeliverableFiles = sb.files.filter((f) => f.area === 'deliverables')
      } catch {
        // non-fatal
      }
    }

    await emitWorkerStartStatusAndActivity(ctx, {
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
    })

    await updateWatchStateAtomic(ctx, project.id, (cur) => ({
      ...cur,
      lastWorkerStatus: 'running',
    }))

    // 4. Build worker prompt & write to isolated per-job prompt file
    const workerEntitlementGate = evaluateWatchRuntimeEntitlement(claimed.project, {
      dispatch,
      collaborationMode: rawWorkerCollaborationMode,
    })
    collaborationMode = workerEntitlementGate.effectiveCollaborationMode
    if (workerEntitlementGate.downgraded) {
      ctx.log('INFO', 'watch_worker_swarm_entitlement_downgraded', {
        projectId: project.id,
        dispatchId,
        reason: workerEntitlementGate.reason,
        upgradePlanName: workerEntitlementGate.upgradePlanName ?? 'none',
      })
    }
    const customInstructions = await loadCustomInstructions(ctx)
    const promptText = buildWorkerPrompt({
      container: ctx.rt.containerCache,
      agentProfile: ctx.rt.agentProfileCache,
      project: claimed.project,
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      dispatch,
      studioNotes: notesBefore,
      conversationId: specialistConversationId,
      handoffContext: workerHandoffContext,
      customInstructions,
      collaborationMode,
      entitlementNotice: workerEntitlementGate.noticeBlock,
    })
    const safeDispatchId = sanitizeSegment(dispatchId)
    const promptFilename =
      safeDispatchId === 'default'
        ? WORKER_PROMPT_FILENAME
        : `.ar-worker-prompt-${safeDispatchId}.md`
    const promptFile = path.join(syncResult.sandboxDir, promptFilename)
    await writeFile(promptFile, promptText, 'utf8')

    const effectiveModel = resolveLaneModel(
      {
        ...ctx.config,
        frontdeskModel: ctx.rt.effectiveFrontdeskModel,
        workerModel: ctx.rt.effectiveWorkerModel,
      },
      {
        project: claimed.project,
        sandboxDir: syncResult.sandboxDir,
        promptFile,
        promptText,
        conversationId: specialistConversationId,
        reason: 'studio_dispatch',
        lane: 'worker',
        dispatch,
        newCustomerEvents: [],
        lastEventSeq: claimed.project.lastEventSeq,
        signal: new AbortController().signal,
      },
    )

    ctx.log('INFO', 'worker_start', {
      projectId: project.id,
      lane: 'worker',
      dispatchId,
      specialistRole: roleKey,
      waveId: dispatch.waveId ?? undefined,
      taskType: dispatch.taskType,
      source: dispatch.source ?? 'frontdesk',
      runner: ctx.config.runner,
      model: effectiveModel ?? 'default',
      resume: Boolean(specialistConversationId),
      conversationId: specialistConversationId ?? 'new',
      hasNotes: notesBefore.trim().length > 0,
    })

    // 4b. Snapshot baseline transcript cursor for pre-existing specialist conversation before invoking runner
    const baselineCursor = await snapshotBaselineTranscriptCursorIfNeeded(
      ctx,
      project.id,
      specialistConversationId,
    )

    if (!ctx.frontdeskActiveRuns.has(project.id)) {
      await writeCoordRoleMarker(syncResult.sandboxDir, {
        role: 'worker',
        projectId: project.id,
      }).catch(() => {})
    }

    // 5. Execute flagship Background Studio Worker turn
    const workerKnownFiles = buildKnownFileNameMap(syncResult)
    const workerTurnKey = `${(watchState?.workerTurnCount ?? 0) + 1}:${dispatchId}:${dispatch.taskType}:${startedAt}`
    let activeWorkerConvId: string | null = specialistConversationId
    const attachWorkerSwarmRelay = (convId: string | null | undefined, forceAttach = false) => {
      if (!workerEntitlementGate.allowSwarmBoardRelay) return
      if ((collaborationMode !== 'swarm' && !forceAttach) || !convId) return
      const relay = ensureSwarmBoardRelayAttached(ctx, {
        projectId: project.id,
        conversationId: convId,
        collaborationMode,
        streamProfile,
        turnBudget,
        forceAttach,
        knownFileNames: workerKnownFiles,
        turnKey: workerTurnKey,
        coordinatorModel: effectiveModel,
      })
      if (relay && !workerSwarmRelays.includes(relay)) {
        workerSwarmRelays.push(relay)
      }
    }
    attachWorkerSwarmRelay(specialistConversationId)

    const workerActivityRelay = new LiveTurnActivityRelay({
      projectId: project.id,
      turnId: `wk_${sanitizeSegment(dispatchId)}_${startedAt}`,
      turnKey: workerTurnKey,
      client: createSwarmBoardSink(ctx, project.id, turnBudget),
      agentRole: roleKey,
      agentLabel: specialistLabel,
      model: effectiveModel,
      lane: 'worker',
      collaborationMode,
      cliStreamProfile: streamProfile,
      turnBudget,
      secrets: ctx.secretsToRedact,
      specialists: resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache),
      knownFileNames: workerKnownFiles,
      conversationId: specialistConversationId,
      resumeTranscriptFromEnd: Boolean(specialistConversationId),
      traceEmitMode: 'folded',
      emitProtocolEvents:
        process.env.AR_WATCH_UPLOAD_TURN_TRACE === '1' ||
        process.env.AR_WATCH_UPLOAD_TURN_TRACE === 'true',
      skipWakeupEmit: isSpecialistJob,
      onLog: (level, event, fields) => ctx.log(level, event, fields),
    })
    workerActivityRelay.start()

    let result: RunnerTurnResult
    const trackedWorkerConvIds = new Set<string>()
    try {
      result = await invokeRunnerWithTimeout(
        ctx,
        {
          project: claimed.project,
          sandboxDir: syncResult.sandboxDir,
          turnTempDir: workerTurnTempDir ?? undefined,
          workspaceMode: ctx.workspaceMode,
          promptFile,
          promptText,
          conversationId: specialistConversationId,
          reason: 'studio_dispatch',
          lane: 'worker',
          model: effectiveModel,
          isolationProfileId: ctx.rt.effectiveIsolationProfileId,
          strictIsolation: ctx.config.strictIsolation,
          assetLockSha256: preparedWorker.assetLockSha256,
          cliStreamProfile: streamProfile,
          collaborationMode,
          dispatch,
          leaseEpoch: claimed.leaseEpoch ?? ctx.leaseManager.getLeaseEpoch?.(project.id),
          leaseToken: claimed.leaseToken ?? ctx.leaseManager.getLeaseToken?.(project.id),
          leaseTokenExpiresAt:
            claimed.leaseTokenExpiresAt ?? ctx.leaseManager.getLeaseTokenExpiresAt?.(project.id),
          workerId: ctx.executorId,
          newCustomerEvents: [],
          lastEventSeq: claimed.project.lastEventSeq,
        },
        ctx.config.runTimeoutMs,
        {
          onConversationId: (convId) => {
            activeWorkerConvId = convId
            workerActivityRelay.setConversationId(convId)
            attachWorkerSwarmRelay(convId)
            if (!trackedWorkerConvIds.has(convId)) {
              trackedWorkerConvIds.add(convId)
              void ensureTrackedTranscriptCursor(ctx, project.id, convId).catch(() => {})
            }
          },
          onStepActivity: (activity) => {
            if (activity.toolName?.toLowerCase() === 'swarm' && activeWorkerConvId) {
              attachWorkerSwarmRelay(activeWorkerConvId, true)
            }
            workerActivityRelay.recordStreamActivity(activity)
          },
        },
      )
      if (result.conversationId) {
        workerActivityRelay.setConversationId(result.conversationId)
      }
    } finally {
      await workerActivityRelay.finish().catch(() => {})
    }

    const nextWorkerConversationId = result.conversationId ?? specialistConversationId
    attachWorkerSwarmRelay(nextWorkerConversationId)

    // Clean 409 lease-fenced step-down: never post duplicate status/activity events or enter error crash loops
    if (ctx.leaseManager.isLeaseFencedOut(project.id)) {
      ctx.log('WARN', 'worker_turn_stepped_down_lease_fenced', {
        projectId: project.id,
        lane: 'worker',
        dispatchId,
        workerId: ctx.executorId,
        durationMs: result.durationMs,
      })
      return false
    }

    const ok = result.exitCode === 0 && !result.timedOut && !result.errorMessage
    const finishedAtIso = new Date().toISOString()

    // Durably register new worker conversationId in transcriptCursors (-1 if absent) BEFORE reporting
    await ensureTrackedTranscriptCursor(ctx, project.id, nextWorkerConversationId)

    // 5b. ALWAYS report worker usage idempotently (both success AND error/timeout!)
    await reportTurnUsage(ctx, {
      projectId: project.id,
      lane: 'worker',
      conversationId: nextWorkerConversationId,
      baselineCursor,
      result,
      turnKey: `${(watchState?.workerTurnCount ?? 0) + 1}:${dispatchId}:${dispatch.taskType}:${startedAt}`,
      model: effectiveModel,
      streamProfile,
      turnBudget,
      role: roleKey,
      waveId: safeWave,
      dispatchId,
      collaborationMode,
    })

    if (ok) {
      return settleWorkerTurnSuccess(ctx, {
        params,
        syncResult,
        result,
        roleKey,
        isSpecialistJob,
        specialistLabel,
        safeWave,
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
      })
    } else {
      return settleWorkerTurnFailure(ctx, {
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
      })
    }
  } catch (err) {
    return handleWorkerTurnException(ctx, {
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
    })
  } finally {
    if (acquiredWorkerLease && typeof ctx.client.releaseWorkerLease === 'function') {
      await ctx.client.releaseWorkerLease(project.id, dispatchId).catch(() => {})
    }
    if (workerSwarmRelays.length > 0) {
      await detachSwarmBoardRelaysForTurn(ctx, workerSwarmRelays, turnBudget)
    }
    if (ctx.activeTurnBudgets.get(project.id) === turnBudget) {
      ctx.activeTurnBudgets.delete(project.id)
    }
    if (ctx.activeTurnBudgets.get(`${project.id}:worker`) === turnBudget) {
      ctx.activeTurnBudgets.delete(`${project.id}:worker`)
    }
    if (workerTurnTempDir) {
      await rm(workerTurnTempDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}
