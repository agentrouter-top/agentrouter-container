// Lane 1 (Frontdesk / Single) turn orchestrator: claim -> entitlement -> prep -> live relay -> runner -> settle.
import { rm } from 'node:fs/promises'
import { isProjectQuotaBlocked, type Project } from '@agentrouter-top/container-protocol'
import { TurnEdgeBudget } from '../edge-filter.ts'
import {
  DEFAULT_FRONTDESK_SOLO_COOLDOWN_SEC,
  DEFAULT_FRONTDESK_SOLO_LIMIT_SEC,
  writeCoordRoleMarker,
} from '../sidecar/coord-discipline.ts'
import type { FrontdeskTurnParams, WatchDaemonContext } from './daemon-context.ts'
import { evaluateWatchRuntimeEntitlement } from './entitlements-effort.ts'
import { tryHandleInstantFirstTurnGreeting } from './instant-greeting-runtime.ts'
import {
  handleFrontdeskSlashAndRatingControls,
  prepareFrontdeskPromptAndContext,
  type PendingHandoffSummaryPayload,
} from './frontdesk-turn-prep.ts'
import {
  handleFrontdeskTurnException,
  settleFrontdeskTurnFailure,
  settleFrontdeskTurnSuccess,
} from './frontdesk-turn-settle.ts'
import { readPendingMeshItems, type PendingMeshInboxItem } from './mesh-inbox.ts'
import { checkPostClaimMeshWakeup } from './mesh-runtime.ts'
import { readPendingPlatformReplies, type PendingPlatformReplyItem } from './platform-reply-inbox.ts'
import { releaseIdleLeaseIfUnused } from './profile-lease-runtime.ts'
import { resolveLaneModel } from './runner-command.ts'
import { invokeRunnerWithTimeout } from './runner-exec-runtime.ts'
import {
  analyzeCustomerBatchSlashIsolation,
  extractLowRatingFollowupSignal,
} from './slash-isolation.ts'
import {
  classifyReactiveSessionFailure,
  evaluateProactiveSessionRotation,
  prepareAutoSessionRotation,
  resolveSessionAutoHandoffConfig,
  type ActiveSessionRotationContext,
} from './session-handoff.ts'
import { LiveTurnActivityRelay, type SwarmBoardRelay } from './swarm-board-relay.ts'
import {
  createSwarmBoardSink,
  detachSwarmBoardRelaysForTurn,
  emitCoordinatorStage,
  ensureSwarmBoardRelayAttached,
} from './team-status-runtime.ts'
import {
  DEFAULT_FRONTDESK_IDLE_STALL_MS,
  DEFAULT_FRONTDESK_TIMEOUT_MS,
  extractCollaborationModeFromEvents,
  resolveCoordinatorLabel,
  resolveTeamSpecialists,
  type CollaborationMode,
  type RunnerTurnResult,
  type WatchLane,
} from './types.ts'
import {
  ensureTrackedTranscriptCursor,
  snapshotBaselineTranscriptCursorIfNeeded,
} from './usage-queue-runtime.ts'
import { reportTurnUsage } from './usage-reporting-runtime.ts'
import { buildKnownFileNameMap, prepareTurnWorkspace } from './workspace-prep-runtime.ts'

export async function executeFrontdeskOrSingleTurn(
  ctx: WatchDaemonContext,
  params: FrontdeskTurnParams,
  launchPendingWorker: (project: Project, nowMs: number) => Promise<unknown>,
): Promise<void> {
  const { project, state, reason, newCustomerEvents, targetSeq } = params
  const startedAt = Date.now()
  const lane: WatchLane = ctx.mode === 'dual' ? 'frontdesk' : 'single'
  let currentConversationId =
    lane === 'frontdesk' ? state.frontdeskConversationId : state.conversationId
  const slashBatch = analyzeCustomerBatchSlashIsolation(newCustomerEvents)
  const lowRatingSignal = extractLowRatingFollowupSignal(newCustomerEvents)
  const effectiveModel = resolveLaneModel(
    {
      ...ctx.config,
      frontdeskModel: ctx.rt.effectiveFrontdeskModel,
      workerModel: ctx.rt.effectiveWorkerModel,
    },
    {
      project,
      sandboxDir: '',
      promptFile: '',
      promptText: '',
      conversationId: currentConversationId,
      reason,
      lane,
      newCustomerEvents,
      lastEventSeq: targetSeq,
      signal: new AbortController().signal,
    },
  )

  const streamProfile = ctx.getEffectiveCliStreamProfile()
  const turnBudget = new TurnEdgeBudget(streamProfile.maxPayloadBytesPerTurn)
  const rawCollaborationMode =
    slashBatch.directiveCommand?.command === 'swarm'
      ? 'swarm'
      : extractCollaborationModeFromEvents(newCustomerEvents)
  let collaborationMode: CollaborationMode = rawCollaborationMode
  const turnSwarmRelays: SwarmBoardRelay[] = []
  ctx.activeTurnBudgets.set(project.id, turnBudget)
  ctx.activeTurnBudgets.set(`${project.id}:${lane}`, turnBudget)

  let turnTempDir: string | null = null
  let claimedLease = false
  let turnSandboxDir = ctx.resolveProjectSandboxDir(project.id)
  let injectedPlatformReplies: PendingPlatformReplyItem[] = []
  let injectedReplyKeys: string[] = []
  let injectedMeshItems: PendingMeshInboxItem[] = []
  let injectedMeshKeys: string[] = []
  let suppressInternalReplyStage = false
  let pendingHandoffSummary: PendingHandoffSummaryPayload | null = null

  try {
    // 1. Claim project (or steal expired dead-worker lease / renew existing lease)
    const claimed = await ctx.leaseManager.claimProjectLease(project, ctx.config.leaseTtlSeconds)
    claimedLease = true
    ctx.clearAffinityWakeup(project.id)
    ctx.knownProjects.set(project.id, claimed.project)

    // Quota guard #3: post-claim check against authoritative server project state
    if (isProjectQuotaBlocked(claimed.project)) {
      ctx.heartbeats.stop(project.id)
      ctx.warmFrontdeskPool.closeProject(project.id)
      ctx.log('INFO', 'quota_blocked_skip', {
        projectId: project.id,
        lane,
        quotaStatus: claimed.project.usageSummary?.quotaStatus ?? 'blocked',
      })
      return
    }

    // Authoritative Watch runtime entitlement gate (blocks/downgrades /swarm when unentitled or reserve_only)
    const entitlementGate = evaluateWatchRuntimeEntitlement(claimed.project, {
      events: newCustomerEvents,
      collaborationMode: rawCollaborationMode,
      slashCommand: slashBatch.directiveCommand?.command ?? null,
    })
    collaborationMode = entitlementGate.effectiveCollaborationMode
    const effectiveSlashDirective =
      slashBatch.directiveCommand &&
      !(entitlementGate.stripSwarmSlashDirective && slashBatch.directiveCommand.command === 'swarm')
        ? {
            command: slashBatch.directiveCommand.command,
            focusText: slashBatch.directiveCommand.rest || undefined,
          }
        : null
    if (entitlementGate.downgraded) {
      ctx.log('INFO', 'watch_swarm_entitlement_downgraded', {
        projectId: project.id,
        lane,
        reason: entitlementGate.reason,
        effectiveMode: entitlementGate.effectiveModeLabel,
        upgradePlanName: entitlementGate.upgradePlanName ?? 'none',
      })
    }
    if (reason === 'mesh_event') {
      const postClaimMesh = await checkPostClaimMeshWakeup({
        claimedProject: claimed.project,
        sandboxDir: turnSandboxDir,
        lane,
        client: ctx.client,
        log: (level, event, fields) => ctx.log(level, event, fields),
      })
      if (!postClaimMesh.shouldProceed) {
        ctx.heartbeats.stop(project.id)
        return
      }
    }
    ctx.leaseManager.startLeaseRenewal(
      project.id,
      claimed.leaseTtlSeconds,
      claimed.leaseExpiresAt,
      claimed.leaseEpoch,
    )

    const controlOutcome = await handleFrontdeskSlashAndRatingControls(ctx, {
      params,
      claimedProject: claimed.project,
      lane,
      currentConversationId,
      slashBatch,
      lowRatingSignal,
    })
    currentConversationId = controlOutcome.currentConversationId
    pendingHandoffSummary = controlOutcome.pendingHandoffSummary
    if (controlOutcome.earlyReturn) {
      return
    }
    const { preloadedHandoffContext, compactSeedPromptText } = controlOutcome

    const preTurnReplies =
      params.platformReplies ?? (await readPendingPlatformReplies(turnSandboxDir))
    suppressInternalReplyStage =
      reason === 'mesh_event' ||
      (reason === 'platform_reply' &&
        preTurnReplies.length > 0 &&
        preTurnReplies.every((r) => r.deliveryPolicy.notifyCustomer === 'internal_only'))

    // 1a. Zero-LLM instant greeting fastpath for brand-new pure greetings (saves ~30s cold boot + 0 tokens)
    const handledInstantGreeting = await tryHandleInstantFirstTurnGreeting(ctx, {
      params,
      claimedProject: claimed.project,
      lane,
      currentConversationId,
      compactSeedPromptText,
      slashBatch,
      effectiveSlashDirective,
      preTurnReplies,
      turnSandboxDir,
      startedAt,
    })
    if (handledInstantGreeting) {
      return
    }

    // 1b. Studio status update strictly AFTER claim + quota pass (coordinator_receipt upload disabled by default)
    if (!suppressInternalReplyStage) {
      await emitCoordinatorStage(ctx, {
        project: claimed.project,
        stage: 'received',
        replyToSeq: targetSeq,
        summary: '正在思考…',
        lane,
        budget: turnBudget,
      })
    }

    // 2. Prepare Cloud-First workspace manifest (zero full-dir disk sync in cloud_mcp mode!)
    const prepared = await prepareTurnWorkspace(ctx, project.id, newCustomerEvents)
    const syncResult = prepared.syncResult
    turnSandboxDir = syncResult.sandboxDir
    turnTempDir = prepared.turnTempDir

    // 2a. Snapshot durable pending Platform Support/Ops replies right at turn start (all turn reasons
    // except bare `/compact` housekeeping, whose compactSeedPromptText bypasses buildFrontdeskPrompt
    // and must NEVER mark unseen pending replies as consumed).
    if (!compactSeedPromptText) {
      injectedPlatformReplies = await readPendingPlatformReplies(syncResult.sandboxDir)
      injectedReplyKeys = injectedPlatformReplies.map((r) => r.dedupeKey)
      injectedMeshItems = await readPendingMeshItems(syncResult.sandboxDir)
      injectedMeshKeys = injectedMeshItems.map((m) => m.dedupeKey)
      suppressInternalReplyStage =
        reason === 'mesh_event' ||
        (reason === 'platform_reply' &&
          injectedPlatformReplies.length > 0 &&
          injectedPlatformReplies.every((r) => r.deliveryPolicy.notifyCustomer === 'internal_only'))
    }

    let effectivePreloadedHandoff = preloadedHandoffContext
    let autoHandoff: ActiveSessionRotationContext | null = null
    const proactiveEval =
      !compactSeedPromptText &&
      slashBatch.controlCommand?.command !== 'clear' &&
      currentConversationId
        ? await evaluateProactiveSessionRotation({
            config: ctx.config,
            state,
            project: claimed.project,
            currentConversationId,
            newCustomerEvents,
            syncResult,
          })
        : {
            shouldRotate: false,
            reason: null,
            metrics: {
              sessionTurnCount: 0,
              sessionBytesIn: 0,
              transcriptBytes: 0,
              turnInputBytes: 0,
              lastContextTokens: 0,
              lastModelStepMs: null,
              idleMs: 0,
            },
          }

    if (proactiveEval.shouldRotate && proactiveEval.reason && currentConversationId) {
      autoHandoff = await prepareAutoSessionRotation(ctx, {
        project: claimed.project,
        state,
        lane,
        previousConversationId: currentConversationId,
        priorHandledSeq: state.lastHandledSeq,
        targetSeq,
        newCustomerEvents,
        syncResult,
        trigger: 'proactive',
        reason: proactiveEval.reason,
        metrics: proactiveEval.metrics,
      })
      currentConversationId = null
      effectivePreloadedHandoff = autoHandoff.handoffContext
    }

    let promptPrep = await prepareFrontdeskPromptAndContext(ctx, {
      params,
      claimedProject: claimed.project,
      lane,
      syncResult,
      turnTempDir,
      currentConversationId,
      preloadedHandoffContext: effectivePreloadedHandoff,
      compactSeedPromptText,
      slashBatch,
      collaborationMode,
      effectiveSlashDirective,
      entitlementNotice: entitlementGate.noticeBlock,
      injectedPlatformReplies,
      injectedMeshItems,
      effectiveModel,
    })

    const seqsSummary =
      newCustomerEvents.length > 0 ? newCustomerEvents.map((e) => e.seq).join(',') : 'initial'

    // 3c. Emit triaging studio status right before invoking Frontdesk runner
    if (!suppressInternalReplyStage) {
      await emitCoordinatorStage(ctx, {
        project: claimed.project,
        stage: 'triaging',
        replyToSeq: targetSeq,
        summary: '正在思考…',
        lane,
        budget: turnBudget,
      })
    }

    // 4. Invoke AI CLI runner (using warm stream-json pool for `agy` Frontdesk when enabled).
    // Zero arbitrary wall-clock kill on active Frontdesk turns (`DEFAULT_FRONTDESK_TIMEOUT_MS = 0`);
    // protect against truly frozen/deadlocked processes with activity-resettable `idleStallMs` (300s default).
    const timeoutMs =
      lane === 'frontdesk'
        ? (ctx.config.frontdeskTimeoutMs ?? DEFAULT_FRONTDESK_TIMEOUT_MS)
        : ctx.config.runTimeoutMs
    const idleStallMs =
      lane === 'frontdesk'
        ? (ctx.config.frontdeskIdleStallMs ?? DEFAULT_FRONTDESK_IDLE_STALL_MS)
        : 0

    if (lane === 'frontdesk') {
      const rawLimit = Number(process.env.AR_FRONTDESK_SOLO_LIMIT_SEC)
      const rawCooldown = Number(process.env.AR_FRONTDESK_SOLO_COOLDOWN_SEC)
      await writeCoordRoleMarker(syncResult.sandboxDir, {
        role: 'frontdesk',
        projectId: project.id,
        limitSec:
          Number.isFinite(rawLimit) && rawLimit > 0
            ? Math.floor(rawLimit)
            : DEFAULT_FRONTDESK_SOLO_LIMIT_SEC,
        cooldownSec:
          Number.isFinite(rawCooldown) && rawCooldown > 0
            ? Math.floor(rawCooldown)
            : DEFAULT_FRONTDESK_SOLO_COOLDOWN_SEC,
      }).catch(() => {})
    }

    const knownFiles = buildKnownFileNameMap(syncResult)
    const activityTurnKey = `${state.turnCount + 1}:${targetSeq}:${startedAt}`
    const coordinatorLabel = resolveCoordinatorLabel(
      ctx.rt.containerCache,
      ctx.rt.agentProfileCache,
    )

    const runFrontdeskAttempt = async (attemptArgs: {
      convId: string | null
      prep: typeof promptPrep
      attemptTag?: string
    }): Promise<{
      result: RunnerTurnResult
      nextConversationId: string | null
      baselineCursor: number
    }> => {
      ctx.log('INFO', 'run_start', {
        projectId: project.id,
        lane,
        reason,
        runner: ctx.config.runner,
        model: effectiveModel ?? 'default',
        effort: attemptArgs.prep.effectiveEffort ?? 'default',
        resume: Boolean(attemptArgs.convId),
        conversationId: attemptArgs.convId ?? 'new',
        eventSeqs: seqsSummary,
        targetSeq,
        downloadedFiles: syncResult.downloaded.length,
        workerActive: attemptArgs.prep.workerActiveNow,
        ...(attemptArgs.attemptTag ? { attempt: attemptArgs.attemptTag } : {}),
      })

      // Snapshot baseline transcript cursor for pre-existing conversations before invoking runner
      const attemptBaselineCursor = await snapshotBaselineTranscriptCursorIfNeeded(
        ctx,
        project.id,
        attemptArgs.convId,
      )

      let activeConvIdForSwarm: string | null = attemptArgs.convId
      const attachTurnSwarmRelay = (convId: string | null | undefined, forceAttach = false) => {
        if (!entitlementGate.allowSwarmBoardRelay) return
        if ((collaborationMode !== 'swarm' && !forceAttach) || !convId) return
        const relay = ensureSwarmBoardRelayAttached(ctx, {
          projectId: project.id,
          conversationId: convId,
          collaborationMode,
          streamProfile,
          turnBudget,
          forceAttach,
          knownFileNames: knownFiles,
          turnKey: activityTurnKey,
          coordinatorModel: effectiveModel,
        })
        if (relay && !turnSwarmRelays.includes(relay)) {
          turnSwarmRelays.push(relay)
        }
      }
      attachTurnSwarmRelay(attemptArgs.convId)

      const activityTurnId = attemptArgs.attemptTag
        ? `${lane}_${targetSeq}_${startedAt}_${attemptArgs.attemptTag}`
        : `${lane}_${targetSeq}_${startedAt}`
      const activityRelay = new LiveTurnActivityRelay({
        projectId: project.id,
        turnId: activityTurnId,
        turnKey: activityTurnKey,
        client: createSwarmBoardSink(ctx, project.id, turnBudget),
        agentRole: 'coordinator',
        agentLabel: coordinatorLabel,
        model: effectiveModel,
        lane: lane === 'single' ? 'frontdesk' : lane,
        collaborationMode,
        cliStreamProfile: streamProfile,
        turnBudget,
        secrets: ctx.secretsToRedact,
        specialists: resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache),
        knownFileNames: knownFiles,
        conversationId: attemptArgs.convId,
        resumeTranscriptFromEnd: Boolean(attemptArgs.convId),
        traceEmitMode: 'folded',
        emitProtocolEvents:
          process.env.AR_WATCH_UPLOAD_TURN_TRACE === '1' ||
          process.env.AR_WATCH_UPLOAD_TURN_TRACE === 'true',
        skipWakeupEmit: true,
        onLog: (level, event, fields) => ctx.log(level, event, fields),
      })
      activityRelay.start()

      let attemptResult: RunnerTurnResult
      const trackedTurnConvIds = new Set<string>()
      try {
        attemptResult = await invokeRunnerWithTimeout(
          ctx,
          {
            project: claimed.project,
            sandboxDir: syncResult.sandboxDir,
            turnTempDir: turnTempDir ?? undefined,
            workspaceMode: ctx.workspaceMode,
            promptFile: attemptArgs.prep.promptFile,
            promptText: attemptArgs.prep.promptText,
            conversationId: attemptArgs.convId,
            reason,
            lane,
            model: effectiveModel,
            effort: attemptArgs.prep.effectiveEffort,
            isolationProfileId: ctx.rt.effectiveIsolationProfileId,
            strictIsolation: ctx.config.strictIsolation,
            assetLockSha256: prepared.assetLockSha256,
            cliStreamProfile: streamProfile,
            collaborationMode,
            leaseEpoch: claimed.leaseEpoch ?? ctx.leaseManager.getLeaseEpoch?.(project.id),
            leaseToken: claimed.leaseToken ?? ctx.leaseManager.getLeaseToken?.(project.id),
            leaseTokenExpiresAt:
              claimed.leaseTokenExpiresAt ?? ctx.leaseManager.getLeaseTokenExpiresAt?.(project.id),
            workerId: ctx.executorId,
            newCustomerEvents,
            lastEventSeq: targetSeq,
          },
          timeoutMs,
          {
            onConversationId: (convId) => {
              activeConvIdForSwarm = convId
              activityRelay.setConversationId(convId)
              attachTurnSwarmRelay(convId)
              if (!trackedTurnConvIds.has(convId)) {
                trackedTurnConvIds.add(convId)
                void ensureTrackedTranscriptCursor(ctx, project.id, convId).catch(() => {})
              }
            },
            onStepActivity: (activity) => {
              if (activity.toolName?.toLowerCase() === 'swarm' && activeConvIdForSwarm) {
                attachTurnSwarmRelay(activeConvIdForSwarm, true)
              }
              activityRelay.recordStreamActivity(activity)
            },
          },
          idleStallMs,
        )
        if (attemptResult.conversationId) {
          activityRelay.setConversationId(attemptResult.conversationId)
        }
      } finally {
        await activityRelay.finish().catch(() => {})
      }

      const resolvedNextConvId = attemptResult.conversationId ?? attemptArgs.convId
      attachTurnSwarmRelay(resolvedNextConvId)
      return {
        result: attemptResult,
        nextConversationId: resolvedNextConvId,
        baselineCursor: attemptBaselineCursor,
      }
    }

    const wasResumingInitial = Boolean(currentConversationId)
    let attempt = await runFrontdeskAttempt({
      convId: currentConversationId,
      prep: promptPrep,
    })

    // If a 409 stale_lease_epoch fenced this worker out mid-turn, step down cleanly
    // with ZERO duplicate bridge writes and ZERO retry-backoff crash loops!
    if (ctx.leaseManager.isLeaseFencedOut(project.id)) {
      ctx.log('WARN', 'frontdesk_turn_stepped_down_lease_fenced', {
        projectId: project.id,
        lane,
        workerId: ctx.executorId,
        durationMs: attempt.result.durationMs,
      })
      return
    }

    let result = attempt.result
    let nextConversationId = attempt.nextConversationId
    let ok = result.exitCode === 0 && !result.timedOut && !result.errorMessage

    // Durably register new conversationId in transcriptCursors (-1 if absent) BEFORE reporting
    // so transient HTTP failures or Watch restarts can NEVER cause Turn 1 to be skipped as baseline!
    await ensureTrackedTranscriptCursor(ctx, project.id, nextConversationId)

    // 4b. ALWAYS report usage idempotently (both success AND error/timeout!)
    const turnKey = `${state.turnCount + 1}:${targetSeq}:${startedAt}`
    let projectAfterUsage =
      (await reportTurnUsage(ctx, {
        projectId: project.id,
        lane,
        conversationId: nextConversationId,
        baselineCursor: attempt.baselineCursor,
        result,
        turnKey,
        model: effectiveModel,
        streamProfile,
        turnBudget,
        role: lane === 'frontdesk' ? 'coordinator' : 'agent',
        collaborationMode,
      })) ??
      ctx.knownProjects.get(project.id) ??
      claimed.project

    // 4c. Reactive L1 -> L2 Cold Handoff Fallback: if resuming an existing CLI session timed out,
    // overflowed context, or crashed on resume, seamlessly rotate ONCE to a fresh L2-seeded session.
    const autoHandoffCfg = resolveSessionAutoHandoffConfig(ctx.config)
    const reactiveReason =
      !ok &&
      wasResumingInitial &&
      !autoHandoff &&
      currentConversationId &&
      autoHandoffCfg.enabled &&
      !ctx.rt.stopping &&
      !ctx.rt.draining &&
      !ctx.leaseManager.isLeaseFencedOut(project.id)
        ? classifyReactiveSessionFailure(result)
        : null

    if (reactiveReason && currentConversationId) {
      autoHandoff = await prepareAutoSessionRotation(ctx, {
        project: projectAfterUsage,
        state,
        lane,
        previousConversationId: currentConversationId,
        priorHandledSeq: state.lastHandledSeq,
        targetSeq,
        newCustomerEvents,
        syncResult,
        trigger: 'reactive',
        reason: reactiveReason,
        metrics: proactiveEval.metrics,
      })
      currentConversationId = null
      promptPrep = await prepareFrontdeskPromptAndContext(ctx, {
        params,
        claimedProject: projectAfterUsage,
        lane,
        syncResult,
        turnTempDir,
        currentConversationId: null,
        preloadedHandoffContext: autoHandoff.handoffContext,
        compactSeedPromptText: null,
        slashBatch,
        collaborationMode,
        effectiveSlashDirective,
        entitlementNotice: entitlementGate.noticeBlock,
        injectedPlatformReplies,
        injectedMeshItems,
        effectiveModel,
      })

      attempt = await runFrontdeskAttempt({
        convId: null,
        prep: promptPrep,
        attemptTag: 'handoff_retry',
      })

      if (ctx.leaseManager.isLeaseFencedOut(project.id)) {
        ctx.log('WARN', 'frontdesk_turn_stepped_down_lease_fenced', {
          projectId: project.id,
          lane,
          workerId: ctx.executorId,
          durationMs: attempt.result.durationMs,
        })
        return
      }

      result = attempt.result
      nextConversationId = attempt.nextConversationId
      ok = result.exitCode === 0 && !result.timedOut && !result.errorMessage

      await ensureTrackedTranscriptCursor(ctx, project.id, nextConversationId)
      projectAfterUsage =
        (await reportTurnUsage(ctx, {
          projectId: project.id,
          lane,
          conversationId: nextConversationId,
          baselineCursor: attempt.baselineCursor,
          result,
          turnKey: `${turnKey}:handoff_retry`,
          model: effectiveModel,
          streamProfile,
          turnBudget,
          role: lane === 'frontdesk' ? 'coordinator' : 'agent',
          collaborationMode,
        })) ??
        ctx.knownProjects.get(project.id) ??
        projectAfterUsage

      if (!ok) {
        ctx.log('WARN', 'session_auto_handoff_retry_failed', {
          projectId: project.id,
          lane,
          reason: reactiveReason,
          previousConversationId: autoHandoff.previousConversationId,
          newConversationId: nextConversationId ?? 'none',
          error: (result.errorMessage ?? result.stderrSummary ?? `exit=${result.exitCode}`).slice(0, 300),
        })
      }
    }

    const turnPromptAndResponseBytes =
      Buffer.byteLength(promptPrep.promptText, 'utf8') +
      Buffer.byteLength(result.responseText ?? result.stdoutSummary ?? '', 'utf8')

    if (ok) {
      const settled = await settleFrontdeskTurnSuccess(ctx, {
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
        handoffContext: promptPrep.handoffContext,
        uploadSoftHint: promptPrep.uploadSoftHint,
        directoryIndexForPrompt: promptPrep.directoryIndexForPrompt,
        imContextEval: promptPrep.imContextEval,
        nextInjectedUserMemorySha256: promptPrep.nextInjectedUserMemorySha256,
        nextInjectedSpacesIndexVersion: promptPrep.nextInjectedSpacesIndexVersion,
        autoHandoff,
        turnPromptAndResponseBytes,
        injectedReplyKeys,
        injectedMeshItems,
        injectedMeshKeys,
        suppressInternalReplyStage,
        launchPendingWorker,
      })
      pendingHandoffSummary = settled.pendingHandoffSummary
    } else {
      await settleFrontdeskTurnFailure(ctx, {
        params,
        lane,
        sandboxDir: syncResult.sandboxDir,
        result,
        nextConversationId,
        compactSeedPromptText,
        autoHandoff,
        injectedReplyKeys,
        injectedMeshKeys,
      })
    }
  } catch (err) {
    await handleFrontdeskTurnException(ctx, {
      err,
      projectId: project.id,
      lane,
      startedAt,
      turnSandboxDir,
      injectedReplyKeys,
      injectedMeshKeys,
    })
  } finally {
    if (turnSwarmRelays.length > 0) {
      await detachSwarmBoardRelaysForTurn(ctx, turnSwarmRelays, turnBudget)
    }
    if (claimedLease && !ctx.leaseManager.isLeaseFencedOut(project.id)) {
      await releaseIdleLeaseIfUnused(ctx, project.id, turnSandboxDir, {
        ignoreCurrentFrontdesk: true,
        clearAffinity: ctx.rt.stopping || ctx.rt.draining,
      })
    }
    if (
      pendingHandoffSummary &&
      !ctx.leaseManager.isLeaseFencedOut(project.id) &&
      typeof ctx.client.updateHandoffSummary === 'function'
    ) {
      const summaryToPost = pendingHandoffSummary
      ctx.enqueueHandoffSummaryUpdate(async () => {
        await ctx.client.updateHandoffSummary(project.id, summaryToPost)
      })
    }
    if (ctx.activeTurnBudgets.get(project.id) === turnBudget) {
      ctx.activeTurnBudgets.delete(project.id)
    }
    if (ctx.activeTurnBudgets.get(`${project.id}:${lane}`) === turnBudget) {
      ctx.activeTurnBudgets.delete(`${project.id}:${lane}`)
    }
    if (turnTempDir) {
      await rm(turnTempDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}
