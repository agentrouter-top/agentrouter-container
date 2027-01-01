// Frontdesk / Single-lane post-turn settlement (success, failure, safety-net dispatch, and exception handling).
import {
  isProjectQuotaBlocked,
  isWorkerQuotaBlocked,
  type CliStreamProfile,
  type DirectoryIndex,
  type HandoffContextResponse,
  type Project,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError } from '../client.ts'
import { TurnEdgeBudget, redactSecrets } from '../edge-filter.ts'
import {
  CHAT_FIRST_ALIGNMENT_HOLD_REASON,
  isChatFirstAlignmentActive,
} from './chat-first-mode.ts'
import type { FrontdeskTurnParams, WatchDaemonContext } from './daemon-context.ts'
import type { PendingHandoffSummaryPayload } from './frontdesk-turn-prep.ts'
import {
  buildClientRollingHandoffSummary,
  computeAffinityRetryDelayMs,
  isAffinityGraceConflict,
  isStaleLeaseEpochError,
  isWorkerDrainingError,
  isWorkerLowHeadroomError,
} from './handoff.ts'
import { detectRateLimit429InText } from './worker-quota-probe.ts'
import type { ImSenderContextTracker } from './im-context.ts'
import type { PendingMeshInboxItem } from './mesh-inbox.ts'
import { settleTurnMeshItemsFailure, settleTurnMeshItemsSuccess } from './mesh-runtime.ts'
import {
  markPlatformRepliesConsumedAtomic,
  recordPlatformReplyAttemptAtomic,
  type PendingPlatformReplyItem,
} from './platform-reply-inbox.ts'
import { updateWatchStateAtomic } from './profile-lease-runtime.ts'
import { detectSafetyNetDispatch } from './prompt-safety.ts'
import { recordRetryBackoff } from './runner-exec-runtime.ts'
import {
  WATCH_COMPACT_CONFIRMATION_REPLY,
  type analyzeCustomerBatchSlashIsolation,
} from './slash-isolation.ts'
import {
  computeNextActiveSessionMetrics,
  recordCompletedSessionRotation,
  upsertArchivedSessionRecord,
  type ActiveSessionRotationContext,
} from './session-handoff.ts'
import {
  fetchAllEventsAfter,
  hasPendingDispatchFile,
  listPendingQueuedDispatchFilenames,
  writeStudioDispatchAtomic,
} from './state.ts'
import { emitCoordinatorStage, emitStructuredStudioStatus } from './team-status-runtime.ts'
import {
  hasConfiguredAgentProfile,
  hasDeliverableOrWorkingArtifacts,
  hasNonVoiceInputFiles,
  isActionableIntakeEvent,
  type PromptSyncResult,
  type RunnerTurnResult,
  type WatchLane,
} from './types.ts'
import {
  buildNextUploadSoftHintState,
  type UploadSoftHintResult,
} from './upload-soft-hint.ts'
import { synthesizeCoordinatorWave } from './wave-synthesis-runtime.ts'

export async function settleFrontdeskTurnSuccess(
  ctx: WatchDaemonContext,
  args: {
    params: FrontdeskTurnParams
    lane: WatchLane
    syncResult: PromptSyncResult
    result: RunnerTurnResult
    nextConversationId: string | null
    projectAfterUsage: Project
    streamProfile: CliStreamProfile
    turnBudget: TurnEdgeBudget
    compactSeedPromptText: string | null
    slashBatch: ReturnType<typeof analyzeCustomerBatchSlashIsolation>
    handoffContext: HandoffContextResponse | null
    uploadSoftHint: UploadSoftHintResult | null
    directoryIndexForPrompt: DirectoryIndex | null
    imContextEval: ReturnType<ImSenderContextTracker['evaluate']>
    nextInjectedUserMemorySha256?: string | null
    nextInjectedSpacesIndexVersion?: string | null
    autoHandoff?: ActiveSessionRotationContext | null
    turnPromptAndResponseBytes?: number
    injectedReplyKeys: string[]
    injectedMeshItems: PendingMeshInboxItem[]
    injectedMeshKeys: string[]
    suppressInternalReplyStage: boolean
    launchPendingWorker: (project: Project, nowMs: number) => Promise<unknown>
  },
): Promise<{ pendingHandoffSummary: PendingHandoffSummaryPayload | null }> {
  const {
    params,
    lane,
    syncResult,
    result,
    nextConversationId,
    projectAfterUsage,
    streamProfile,
    turnBudget,
    compactSeedPromptText,
    slashBatch,
    handoffContext,
    uploadSoftHint,
    directoryIndexForPrompt,
    imContextEval,
    nextInjectedUserMemorySha256,
    nextInjectedSpacesIndexVersion,
    autoHandoff,
    turnPromptAndResponseBytes,
    injectedReplyKeys,
    injectedMeshItems,
    injectedMeshKeys,
    suppressInternalReplyStage,
    launchPendingWorker,
  } = args
  const { project, state, newCustomerEvents, targetSeq } = params

  if (imContextEval?.key) {
    ctx.imContextTracker.commit(project.id, imContextEval.key)
  }
  if (injectedReplyKeys.length > 0) {
    await markPlatformRepliesConsumedAtomic(syncResult.sandboxDir, injectedReplyKeys)
  }
  await settleTurnMeshItemsSuccess({
    sandboxDir: syncResult.sandboxDir,
    items: injectedMeshItems,
    dedupeKeys: injectedMeshKeys,
    client: ctx.client,
  })

  let safeHandledSeq = Math.max(state.lastHandledSeq, targetSeq)
  let sawAgentTextReplyAfterTarget = false
  try {
    const postEvents = await fetchAllEventsAfter(ctx.client, project.id, safeHandledSeq)
    for (const evt of postEvents) {
      if (evt.actor.role === 'agent' && evt.payload.kind === 'text') {
        sawAgentTextReplyAfterTarget = true
      }
      if (isActionableIntakeEvent(evt)) {
        // Stop before any newly arrived customer/signal event so the next pass processes it
        break
      }
      if (evt.seq > safeHandledSeq) {
        safeHandledSeq = evt.seq
      }
    }
  } catch {
    // Non-fatal: next sweep will advance past non-customer events safely
  }

  if (
    compactSeedPromptText &&
    !sawAgentTextReplyAfterTarget &&
    typeof ctx.client.postEvent === 'function'
  ) {
    const confirmRes = await ctx.client
      .postEvent(project.id, {
        idempotencyKey: `slash_compact_${project.id}_${targetSeq}`,
        payload: {
          kind: 'text',
          body: WATCH_COMPACT_CONFIRMATION_REPLY,
          format: 'plain',
          attachments: [],
          meta: {
            slashCommandResult: 'compact',
            conversationId: nextConversationId,
          },
        },
      })
      .catch(() => null)
    if (confirmRes?.event?.seq && confirmRes.event.seq > safeHandledSeq) {
      safeHandledSeq = confirmRes.event.seq
    }
  }

  const updatedState = await updateWatchStateAtomic(
    ctx,
    project.id,
    (cur) => {
      const nextHandledSeq = Math.max(cur.lastHandledSeq, safeHandledSeq)
      const nextUploadHintState = uploadSoftHint
        ? buildNextUploadSoftHintState({
            priorState: cur.uploadHintState,
            hintResult: uploadSoftHint,
            targetSeq: nextHandledSeq,
          })
        : cur.uploadHintState
      const nextIndexedFilesSignature = directoryIndexForPrompt
        ? directoryIndexForPrompt.filesSignature
        : compactSeedPromptText || slashBatch.controlCommand?.command === 'clear'
          ? null
          : (cur.lastIndexedFilesSignature ?? null)
      const isSlashReset = Boolean(
        compactSeedPromptText || slashBatch.controlCommand?.command === 'clear',
      )
      const isConversationReset = isSlashReset || Boolean(autoHandoff)
      const nowIso = new Date().toISOString()
      const nextUserMemorySha256 = isSlashReset
        ? null
        : nextInjectedUserMemorySha256 !== undefined
          ? nextInjectedUserMemorySha256
          : (cur.lastInjectedUserMemorySha256 ?? null)
      const nextSpacesIndexVer = isSlashReset
        ? null
        : nextInjectedSpacesIndexVersion !== undefined
          ? nextInjectedSpacesIndexVersion
          : (cur.lastInjectedSpacesIndexVersion ?? null)
      const prevActiveConvId =
        lane === 'frontdesk' ? cur.frontdeskConversationId : cur.conversationId
      const nextActiveSession = computeNextActiveSessionMetrics({
        existing: cur.activeSession,
        previousConversationId: prevActiveConvId,
        priorProjectTurnCount: cur.turnCount,
        nextConversationId,
        turnPromptAndResponseBytes: turnPromptAndResponseBytes ?? 0,
        projectTrafficBytesIn: projectAfterUsage.usageSummary?.trafficBytesIn ?? 0,
        wasReset: isConversationReset,
        nowIso,
      })
      const nextArchivedSessions = autoHandoff
        ? upsertArchivedSessionRecord(cur.archivedSessions, {
            ...autoHandoff.archivedRecord,
            replacedByConversationId: nextConversationId,
          })
        : cur.archivedSessions
      return {
        ...cur,
        runner: ctx.config.runner,
        conversationId: nextConversationId,
        frontdeskConversationId:
          lane === 'frontdesk' ? nextConversationId : cur.frontdeskConversationId,
        lastHandledSeq: nextHandledSeq,
        initialized: true,
        lastRunAt: nowIso,
        lastRunStatus: 'ok',
        lastError: null,
        turnCount: cur.turnCount + 1,
        ...(nextUploadHintState ? { uploadHintState: nextUploadHintState } : {}),
        lastIndexedFilesSignature: nextIndexedFilesSignature,
        lastInjectedUserMemorySha256: nextUserMemorySha256,
        lastInjectedSpacesIndexVersion: nextSpacesIndexVer,
        activeSession: nextActiveSession,
        ...(nextArchivedSessions ? { archivedSessions: nextArchivedSessions } : {}),
      }
    },
    state,
    compactSeedPromptText || slashBatch.controlCommand?.command === 'clear' || autoHandoff
      ? { resetConversation: true }
      : undefined,
  )
  ctx.frontdeskRetryState.delete(project.id)

  if (autoHandoff) {
    await recordCompletedSessionRotation(ctx, {
      projectId: project.id,
      lane,
      targetSeq,
      rotation: autoHandoff,
      newConversationId: nextConversationId,
      suppressInternalReplyStage,
    })
  }

  // Prepare Cloud Rolling Handoff Memory (L2) update; dispatched right after idle-lease
  // release in finally so `/release` and `/handoff-summary` never contend on the same project row.
  let pendingHandoffSummary: PendingHandoffSummaryPayload | null = null
  if (typeof ctx.client.updateHandoffSummary === 'function') {
    const summaryText = buildClientRollingHandoffSummary({
      project: projectAfterUsage,
      previousSummary: handoffContext?.handoffSummary ?? projectAfterUsage.handoffSummary,
      handledEvents: newCustomerEvents,
      assistantSummary: result.responseText ?? result.stdoutSummary ?? null,
      secretsToRedact: ctx.secretsToRedact,
    })
    const summarySeq = Math.max(updatedState.lastHandledSeq, targetSeq)
    pendingHandoffSummary = {
      handoffSummary: summaryText,
      handoffSummarySeq: summarySeq,
      ...(ctx.rt.draining || ctx.rt.stopping ? {} : { preferredExecutorId: ctx.executorId }),
    }
  }

  const trafficStats = ctx.getClientTrafficStats()
  ctx.log('INFO', 'run_finish', {
    projectId: project.id,
    lane,
    status: 'ok',
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    conversationId: nextConversationId ?? 'none',
    lastHandledSeq: updatedState.lastHandledSeq,
    turnCount: updatedState.turnCount,
    cliStreamTier: streamProfile.tier,
    edgeFilteredBytesSaved: turnBudget.bytesSaved,
    trafficBytesIn: trafficStats.bytesIn,
    trafficBytesOut: trafficStats.bytesOut,
    subagentRunsCount: ctx.rt.lastSubagentRunsCount,
  })

  // 5. In dual mode, check Chat-First alignment hold & worker quota guard #4 BEFORE safety-net dispatch & worker launch!
  if (lane === 'frontdesk' && !ctx.rt.stopping) {
    const chatFirstHeld = isChatFirstAlignmentActive(projectAfterUsage)
    const fullyQuotaBlocked = isProjectQuotaBlocked(projectAfterUsage)
    const workerQuotaPaused = isWorkerQuotaBlocked(projectAfterUsage)

    if (chatFirstHeld) {
      if (!suppressInternalReplyStage) {
        await emitCoordinatorStage(ctx, {
          project: projectAfterUsage,
          stage: 'replying',
          replyToSeq: targetSeq,
          summary: '已生成回复',
          lane,
        })
      }
      ctx.log('INFO', 'worker_dispatch_skipped', {
        projectId: project.id,
        reason: CHAT_FIRST_ALIGNMENT_HOLD_REASON,
        source: 'frontdesk_settle',
      })
    } else if (workerQuotaPaused) {
      if (!suppressInternalReplyStage) {
        await emitCoordinatorStage(ctx, {
          project: projectAfterUsage,
          stage: 'replying',
          replyToSeq: targetSeq,
          summary: '已生成回复',
          lane,
        })
      }
      if (fullyQuotaBlocked) {
        ctx.warmFrontdeskPool.closeProject(project.id)
        ctx.heartbeats.stop(project.id)
        ctx.log('INFO', 'worker_skipped_quota_blocked', {
          projectId: project.id,
          quotaStatus: projectAfterUsage.usageSummary?.quotaStatus ?? 'blocked',
        })
      } else {
        // Frontdesk stays warm & open in `reserve_only`; queued dispatches stay untouched on disk!
        ctx.log('INFO', 'worker_skipped_reserve_protected', {
          projectId: project.id,
          workerQuotaState:
            projectAfterUsage.usageSummary?.laneQuota?.workerQuotaState ?? 'reserve_only',
        })
      }
    } else {
      let hasDispatch = await hasPendingDispatchFile(syncResult.sandboxDir)
      let dispatchedWaveId: string | undefined
      let dispatchedCount: number | undefined

      if (!hasDispatch) {
        const safetyDispatch = detectSafetyNetDispatch(newCustomerEvents, {
          project: projectAfterUsage,
          hasNonVoiceInputs: hasNonVoiceInputFiles(syncResult),
          hasDeliverableOrWorkingArtifacts: hasDeliverableOrWorkingArtifacts(syncResult),
          workerRunningNow: ctx.getProjectActiveWorkerCount(project.id) > 0,
        })
        if (safetyDispatch) {
          const shouldSynthesizeWave =
            hasConfiguredAgentProfile(ctx.rt.containerCache, ctx.rt.agentProfileCache) ||
            Boolean(safetyDispatch.annotationIds?.length) ||
            hasDeliverableOrWorkingArtifacts(syncResult)

          if (shouldSynthesizeWave) {
            const waveInfo = await synthesizeCoordinatorWave(ctx, {
              project: projectAfterUsage,
              sandboxDir: syncResult.sandboxDir,
              safetyDispatch,
            })
            dispatchedWaveId = waveInfo.waveId
            dispatchedCount = waveInfo.specialistCount
          } else {
            await writeStudioDispatchAtomic(syncResult.sandboxDir, safetyDispatch)
            dispatchedCount = 1
          }
          hasDispatch = true
          ctx.log('INFO', 'safety_net_dispatch', {
            projectId: project.id,
            taskType: safetyDispatch.taskType,
            eventSeqs: safetyDispatch.triggerEventSeqs?.join(',') ?? '',
            waveId: dispatchedWaveId,
          })
        }
      } else {
        const queuedFiles = await listPendingQueuedDispatchFilenames(syncResult.sandboxDir)
        dispatchedCount = Math.max(1, queuedFiles.length)
      }

      if (hasDispatch) {
        if (!suppressInternalReplyStage) {
          await emitCoordinatorStage(ctx, {
            project: projectAfterUsage,
            stage: 'dispatching',
            replyToSeq: targetSeq,
            summary: '已分派专才协同处理',
            specialistCount: dispatchedCount,
            waveId: dispatchedWaveId,
            lane,
          })
        }
      } else if (!suppressInternalReplyStage) {
        await emitCoordinatorStage(ctx, {
          project: projectAfterUsage,
          stage: 'replying',
          replyToSeq: targetSeq,
          summary: '已生成回复',
          lane,
        })
      }

      await launchPendingWorker(projectAfterUsage, Date.now())
    }
  } else if (!suppressInternalReplyStage) {
    await emitCoordinatorStage(ctx, {
      project: projectAfterUsage,
      stage: 'replying',
      replyToSeq: targetSeq,
      summary: '已生成回复',
      lane,
    })
  }

  return { pendingHandoffSummary }
}

export async function settleFrontdeskTurnFailure(
  ctx: WatchDaemonContext,
  args: {
    params: FrontdeskTurnParams
    lane: WatchLane
    sandboxDir: string
    result: RunnerTurnResult
    nextConversationId: string | null
    compactSeedPromptText: string | null
    autoHandoff?: ActiveSessionRotationContext | null
    injectedReplyKeys: string[]
    injectedMeshKeys: string[]
  },
): Promise<void> {
  const {
    params,
    lane,
    sandboxDir,
    result,
    nextConversationId,
    compactSeedPromptText,
    autoHandoff,
    injectedReplyKeys,
    injectedMeshKeys,
  } = args
  const { project, state } = params

  if (injectedReplyKeys.length > 0) {
    const { dropped } = await recordPlatformReplyAttemptAtomic(sandboxDir, injectedReplyKeys)
    for (const item of dropped) {
      ctx.log('ERROR', 'platform_reply_dropped_max_attempts', {
        projectId: project.id,
        signalId: item.signalId,
        threadId: item.threadId,
        dedupeKey: item.dedupeKey,
        attempts: item.attempts,
      })
    }
  }
  await settleTurnMeshItemsFailure({
    projectId: project.id,
    sandboxDir,
    dedupeKeys: injectedMeshKeys,
    client: ctx.client,
    log: (level, event, fields) => ctx.log(level, event, fields),
  })
  const errorText = redactSecrets(
    result.errorMessage || result.stderrSummary || `Runner exited with code ${result.exitCode}`,
    ctx.secretsToRedact,
  )
  const rateLimitHit = detectRateLimit429InText(
    `${result.errorMessage ?? ''}\n${result.stderrSummary ?? ''}`,
  )
  if (rateLimitHit.is429) {
    await ctx.reportUpstreamRateLimit429(rateLimitHit.retryAfterMs, `frontdesk:${project.id}`)
  }
  const failedAtIso = new Date().toISOString()
  const projectTrafficIn = Math.max(
    0,
    Math.floor(
      ctx.knownProjects.get(project.id)?.usageSummary?.trafficBytesIn ??
        project.usageSummary?.trafficBytesIn ??
        0,
    ),
  )
  await updateWatchStateAtomic(
    ctx,
    project.id,
    (cur) => ({
      ...cur,
      runner: ctx.config.runner,
      conversationId: nextConversationId,
      frontdeskConversationId:
        lane === 'frontdesk' ? nextConversationId : cur.frontdeskConversationId,
      ...(compactSeedPromptText || autoHandoff
        ? {
            lastIndexedFilesSignature: null,
            // Distinguish a failed brand-new post-rotation session from a pre-upgrade legacy session
            // so the next poll does not treat it as already bloated and loop rotations.
            activeSession: nextConversationId
              ? {
                  conversationId: nextConversationId,
                  startedAt: failedAtIso,
                  updatedAt: failedAtIso,
                  turnCount: 0,
                  promptBytesIn: 0,
                  trafficBaselineBytesIn: projectTrafficIn,
                }
              : null,
          }
        : {}),
      ...(autoHandoff
        ? {
            archivedSessions: upsertArchivedSessionRecord(cur.archivedSessions, {
              ...autoHandoff.archivedRecord,
              replacedByConversationId: nextConversationId,
            }),
          }
        : {}),
      lastRunAt: failedAtIso,
      lastRunStatus: 'error',
      lastError: errorText.slice(0, 500),
    }),
    state,
    compactSeedPromptText || autoHandoff ? { resetConversation: true } : undefined,
  )
  recordRetryBackoff(ctx.baseRetryMs, ctx.frontdeskRetryState, project.id)
  if (!ctx.leaseManager.isLeaseFencedOut(project.id)) {
    await emitStructuredStudioStatus(ctx, project.id, {
      coordinatorStage: null,
      lane,
    }).catch(() => {})
    const targetSeq = params.targetSeq
    const consecutiveFailures = ctx.frontdeskRetryState.get(project.id)?.failures ?? 0
    if (
      targetSeq > 0 &&
      consecutiveFailures >= 3 &&
      typeof ctx.client.postEvent === 'function'
    ) {
      await ctx.client
        .postEvent(project.id, {
          idempotencyKey: `turn-status:failed:turn:${targetSeq}`,
          payload: {
            kind: 'turn_status',
            turnId: `turn:${targetSeq}`,
            status: 'failed',
            label: '处理未完成，请稍后重试',
            replyToSeq: targetSeq,
            lane: lane === 'single' ? 'frontdesk' : lane,
          },
        })
        .catch(() => {})
    }
  }

  ctx.log('ERROR', 'run_finish', {
    projectId: project.id,
    lane,
    status: result.timedOut ? 'timeout' : 'error',
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    conversationId: nextConversationId ?? 'none',
    error: errorText.slice(0, 300),
  })
}

export async function handleFrontdeskTurnException(
  ctx: WatchDaemonContext,
  args: {
    err: unknown
    projectId: string
    lane: WatchLane
    startedAt: number
    turnSandboxDir: string
    injectedReplyKeys: string[]
    injectedMeshKeys: string[]
  },
): Promise<void> {
  const { err, projectId, lane, startedAt, turnSandboxDir, injectedReplyKeys, injectedMeshKeys } =
    args
  const durationMs = Date.now() - startedAt
  if (isAffinityGraceConflict(err)) {
    const retryAfterMs = computeAffinityRetryDelayMs(err)
    ctx.frontdeskRetryState.set(projectId, {
      failures: 0,
      nextRetryAt: Date.now() + retryAfterMs,
    })
    ctx.scheduleAffinityWakeup(projectId, retryAfterMs)
    ctx.log('INFO', 'affinity_grace_deferred', {
      projectId,
      lane,
      preferredExecutorId: String(err.details?.preferredExecutorId ?? ''),
      retryAfterMs,
      durationMs,
    })
    return
  }
  if (isWorkerLowHeadroomError(err) || isWorkerDrainingError(err)) {
    const retryAfterMs = computeAffinityRetryDelayMs(err)
    ctx.frontdeskRetryState.set(projectId, {
      failures: 0,
      nextRetryAt: Date.now() + retryAfterMs,
    })
    if (isWorkerLowHeadroomError(err)) {
      ctx.scheduleAffinityWakeup(projectId, retryAfterMs)
    }
    ctx.log('INFO', 'worker_quota_routing_deferred', {
      projectId,
      lane,
      code: err.code,
      preferredWorkerId: String(err.details?.preferredWorkerId ?? ''),
      retryAfterMs,
      durationMs,
    })
    return
  }
  if (isStaleLeaseEpochError(err)) {
    ctx.leaseManager.handleLeaseFenced(projectId, err, 'frontdesk_exception')
    ctx.log('WARN', 'stale_lease_epoch_aborted', {
      projectId,
      lane,
      durationMs,
    })
    return
  }
  if (err instanceof BridgeHttpError && err.status === 409) {
    ctx.log('WARN', 'claim_conflict', {
      projectId,
      lane,
      code: err.code,
      durationMs,
    })
    return
  }
  const rateLimitExc = detectRateLimit429InText(err instanceof Error ? err.message : String(err))
  if (rateLimitExc.is429) {
    await ctx.reportUpstreamRateLimit429(rateLimitExc.retryAfterMs, `frontdesk_exc:${projectId}`)
  }
  const msg = redactSecrets(
    err instanceof Error ? err.message : String(err),
    ctx.secretsToRedact,
  )
  if (injectedReplyKeys.length > 0) {
    const { dropped } = await recordPlatformReplyAttemptAtomic(
      turnSandboxDir,
      injectedReplyKeys,
    ).catch(() => ({ dropped: [] as PendingPlatformReplyItem[] }))
    for (const item of dropped) {
      ctx.log('ERROR', 'platform_reply_dropped_max_attempts', {
        projectId,
        signalId: item.signalId,
        threadId: item.threadId,
        dedupeKey: item.dedupeKey,
        attempts: item.attempts,
      })
    }
  }
  await settleTurnMeshItemsFailure({
    projectId,
    sandboxDir: turnSandboxDir,
    dedupeKeys: injectedMeshKeys,
    client: ctx.client,
    log: (level, event, fields) => ctx.log(level, event, fields),
  })
  recordRetryBackoff(ctx.baseRetryMs, ctx.frontdeskRetryState, projectId)
  ctx.log('ERROR', 'run_exception', {
    projectId,
    lane,
    durationMs,
    error: msg.slice(0, 300),
  })
}
