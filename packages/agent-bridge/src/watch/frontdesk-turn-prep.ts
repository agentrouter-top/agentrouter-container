// Frontdesk / Single-lane slash-control handlers (/clear, /compact, allowlist, low-rating) & prompt assembly.
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  DirectoryIndex,
  HandoffContextResponse,
  Project,
  ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { listBridgeImContacts } from '../client-im.ts'
import type { FrontdeskTurnParams, WatchDaemonContext } from './daemon-context.ts'
import {
  ImSenderContextTracker,
  buildImSenderContextFromContact,
  resolveTurnSenderFromInputs,
} from './im-context.ts'
import type { PendingMeshInboxItem } from './mesh-inbox.ts'
import {
  resolveSpacesIndexForMainTurn,
  resolveUserMemoryForFrontdeskTurn,
} from './memory-envelope.ts'
import type { PendingPlatformReplyItem } from './platform-reply-inbox.ts'
import { isTrivialGreetingTurn } from './greeting-fastpath.ts'
import { loadCustomInstructions, updateWatchStateAtomic } from './profile-lease-runtime.ts'
import { buildFrontdeskPrompt, buildWatchPrompt } from './prompt-builders.ts'
import { resolveLaneEffort } from './runner-command.ts'
import {
  WATCH_BLOCKED_SLASH_REPLY,
  WATCH_CLEAR_CONFIRMATION_REPLY,
  analyzeCustomerBatchSlashIsolation,
  buildCompactSeedPrompt,
  buildCompactedHandoffMemory,
  buildLowRatingFollowupMessage,
  extractLowRatingFollowupSignal,
  type WatchDirectiveSlashCommand,
} from './slash-isolation.ts'
import { fetchAllEventsAfter, readStudioStatus } from './state.ts'
import {
  FRONTDESK_PROMPT_FILENAME,
  WATCH_PROMPT_FILENAME,
  type CollaborationMode,
  type PromptSyncResult,
  type WatchLane,
} from './types.ts'
import { detectUploadSoftHint, type UploadSoftHintResult } from './upload-soft-hint.ts'
import { prepareVoiceAttachmentsForTurn } from './voice.ts'

export interface PendingHandoffSummaryPayload {
  handoffSummary: string
  handoffSummarySeq: number
  preferredExecutorId?: string
}

export interface FrontdeskControlOutcome {
  earlyReturn: boolean
  currentConversationId: string | null
  pendingHandoffSummary: PendingHandoffSummaryPayload | null
  preloadedHandoffContext: HandoffContextResponse | null
  compactSeedPromptText: string | null
}

export async function handleFrontdeskSlashAndRatingControls(
  ctx: WatchDaemonContext,
  args: {
    params: FrontdeskTurnParams
    claimedProject: Project
    lane: WatchLane
    currentConversationId: string | null
    slashBatch: ReturnType<typeof analyzeCustomerBatchSlashIsolation>
    lowRatingSignal: ReturnType<typeof extractLowRatingFollowupSignal>
  },
): Promise<FrontdeskControlOutcome> {
  const { params, claimedProject, lane, slashBatch, lowRatingSignal } = args
  const { project, state, newCustomerEvents, targetSeq } = params
  let currentConversationId = args.currentConversationId
  let pendingHandoffSummary: PendingHandoffSummaryPayload | null = null

  // Layer 3a: Strict CLI slash command allowlist — NEVER pass unknown leading `/xxx` to `agy`!
  if (slashBatch.allEventsBlocked) {
    ctx.log('INFO', 'slash_command_blocked', {
      projectId: project.id,
      lane,
      commands: slashBatch.blockedCommands.join(','),
      targetSeq,
    })
    if (typeof ctx.client.postEvent === 'function') {
      await ctx.client
        .postEvent(project.id, {
          idempotencyKey: `slash_blocked_${project.id}_${targetSeq}`,
          payload: {
            kind: 'text',
            body: WATCH_BLOCKED_SLASH_REPLY,
            format: 'plain',
            attachments: [],
            meta: {
              slashCommandBlocked: true,
              blockedCommands: slashBatch.blockedCommands,
            },
          },
        })
        .catch(() => {})
    }
    await updateWatchStateAtomic(
      ctx,
      project.id,
      (cur) => ({
        ...cur,
        lastHandledSeq: Math.max(cur.lastHandledSeq, targetSeq),
        initialized: true,
        lastRunAt: new Date().toISOString(),
        lastRunStatus: 'ok',
        lastError: null,
      }),
      state,
    )
    return {
      earlyReturn: true,
      currentConversationId,
      pendingHandoffSummary,
      preloadedHandoffContext: null,
      compactSeedPromptText: null,
    }
  }

  // Non-intrusive gentle follow-up for low inline rating signals (`<= 3`, idle, non-manual_release)
  if (
    lowRatingSignal &&
    newCustomerEvents.every((e) => e.actor.role !== 'customer') &&
    claimedProject.deliveryReleaseMode !== 'manual_release'
  ) {
    const dedupeKey = `${project.id}:${lowRatingSignal.ratingEventId}`
    if (!ctx.handledLowRatingIds.has(dedupeKey)) {
      ctx.handledLowRatingIds.add(dedupeKey)
      if (typeof ctx.client.postEvent === 'function') {
        await ctx.client
          .postEvent(project.id, {
            idempotencyKey: `rating_followup_${lowRatingSignal.ratingEventId}`.slice(0, 128),
            payload: {
              kind: 'text',
              body: buildLowRatingFollowupMessage(lowRatingSignal.rating),
              format: 'plain',
              attachments: [],
              meta: {
                kind: 'rating_inline_followup',
                rating: lowRatingSignal.rating,
                ratingEventId: lowRatingSignal.ratingEventId,
              },
            },
          })
          .catch(() => {})
      }
    }
    await updateWatchStateAtomic(
      ctx,
      project.id,
      (cur) => ({
        ...cur,
        lastHandledSeq: Math.max(cur.lastHandledSeq, targetSeq),
        initialized: true,
        lastRunAt: new Date().toISOString(),
        lastRunStatus: 'ok',
        lastError: null,
      }),
      state,
    )
    return {
      earlyReturn: true,
      currentConversationId,
      pendingHandoffSummary,
      preloadedHandoffContext: null,
      compactSeedPromptText: null,
    }
  }

  // Layer 3b: Real `/clear` handler — resets Frontdesk conversationId cleanly while preserving ALL files & UI chat history!
  let compactSeedPromptText: string | null = null
  let compactSeedFocus: string | null = null
  if (slashBatch.controlCommand?.command === 'clear') {
    const prevConvId = currentConversationId
    ctx.warmFrontdeskPool.closeProject(project.id)
    currentConversationId = null
    await updateWatchStateAtomic(
      ctx,
      project.id,
      (cur) => ({
        ...cur,
        conversationId: null,
        frontdeskConversationId: null,
        activeSession: null,
        lastIndexedFilesSignature: null,
        lastInjectedUserMemorySha256: null,
        lastInjectedSpacesIndexVersion: null,
        lastHandledSeq: Math.max(cur.lastHandledSeq, targetSeq),
        initialized: true,
        lastRunAt: new Date().toISOString(),
        lastRunStatus: 'ok',
        lastError: null,
      }),
      state,
      { resetConversation: true },
    )
    if (typeof ctx.client.updateHandoffSummary === 'function') {
      pendingHandoffSummary = {
        handoffSummary: `Context window reset cleanly by customer (/clear at seq #${targetSeq}). Start fresh while keeping all workspace files accessible on demand.`,
        handoffSummarySeq: targetSeq,
        ...(ctx.rt.draining || ctx.rt.stopping ? {} : { preferredExecutorId: ctx.executorId }),
      }
    }
    ctx.log('INFO', 'slash_clear_executed', {
      projectId: project.id,
      lane,
      previousConversationId: prevConvId ?? 'none',
      targetSeq,
      hasFollowupText: Boolean(slashBatch.controlCommand.rest),
    })
    if (!slashBatch.controlCommand.rest) {
      if (typeof ctx.client.postEvent === 'function') {
        await ctx.client
          .postEvent(project.id, {
            idempotencyKey: `slash_clear_${project.id}_${targetSeq}`,
            payload: {
              kind: 'text',
              body: WATCH_CLEAR_CONFIRMATION_REPLY,
              format: 'plain',
              attachments: [],
              meta: { slashCommandResult: 'clear', previousConversationId: prevConvId },
            },
          })
          .catch(() => {})
      }
      return {
        earlyReturn: true,
        currentConversationId,
        pendingHandoffSummary,
        preloadedHandoffContext: null,
        compactSeedPromptText: null,
      }
    }
  }

  // Layer 3c: Real `/compact` handler — summarizes active project context into compact handoff memory,
  // resets old conversationId, and starts a fresh conversationId seeded with that summary (preserving ALL files & UI history!).
  let preloadedHandoffContext: HandoffContextResponse | null = null
  if (slashBatch.controlCommand?.command === 'compact') {
    const prevConvId = currentConversationId
    if (typeof ctx.client.getHandoffContext === 'function') {
      preloadedHandoffContext = await ctx.client.getHandoffContext(project.id).catch(() => null)
    }
    let recentEventsForCompact: ProjectEvent[] = []
    try {
      recentEventsForCompact = await fetchAllEventsAfter(
        ctx.client,
        project.id,
        Math.max(0, targetSeq - 40),
      )
    } catch {
      recentEventsForCompact = [...newCustomerEvents]
    }
    const compactedSummary = buildCompactedHandoffMemory({
      project: claimedProject,
      handoffContext: preloadedHandoffContext,
      recentEvents: recentEventsForCompact,
      focusNote: slashBatch.controlCommand.rest || undefined,
      secretsToRedact: ctx.secretsToRedact,
    })
    if (typeof ctx.client.updateHandoffSummary === 'function') {
      await ctx.client
        .updateHandoffSummary(project.id, {
          handoffSummary: compactedSummary,
          handoffSummarySeq: targetSeq,
          ...(ctx.rt.draining || ctx.rt.stopping ? {} : { preferredExecutorId: ctx.executorId }),
        })
        .catch(() => {})
    }
    ctx.warmFrontdeskPool.closeProject(project.id)
    currentConversationId = null
    await updateWatchStateAtomic(
      ctx,
      project.id,
      (cur) => ({
        ...cur,
        conversationId: null,
        frontdeskConversationId: null,
        activeSession: null,
        lastIndexedFilesSignature: null,
        lastInjectedUserMemorySha256: null,
        lastInjectedSpacesIndexVersion: null,
        initialized: true,
      }),
      state,
      { resetConversation: true },
    )
    preloadedHandoffContext = {
      projectId: claimedProject.id,
      sessionEpoch: preloadedHandoffContext?.sessionEpoch ?? claimedProject.sessionEpoch ?? 1,
      preferredExecutorId: ctx.executorId,
      handoffSummary: compactedSummary,
      handoffSummarySeq: targetSeq,
      recentTurns: preloadedHandoffContext?.recentTurns ?? [],
      spaceManifest: preloadedHandoffContext?.spaceManifest ?? [],
      unresolvedAnnotations: preloadedHandoffContext?.unresolvedAnnotations ?? [],
    }
    compactSeedFocus = slashBatch.controlCommand.rest || null
    compactSeedPromptText = buildCompactSeedPrompt({
      project: claimedProject,
      compactedSummary,
      focusNote: compactSeedFocus ?? undefined,
    })
    ctx.log('INFO', 'slash_compact_prepared', {
      projectId: project.id,
      lane,
      previousConversationId: prevConvId ?? 'none',
      summaryChars: compactedSummary.length,
      targetSeq,
    })
  }

  return {
    earlyReturn: false,
    currentConversationId,
    pendingHandoffSummary,
    preloadedHandoffContext,
    compactSeedPromptText,
  }
}

export async function prepareFrontdeskPromptAndContext(
  ctx: WatchDaemonContext,
  args: {
    params: FrontdeskTurnParams
    claimedProject: Project
    lane: WatchLane
    syncResult: PromptSyncResult
    turnTempDir: string | null
    currentConversationId: string | null
    preloadedHandoffContext: HandoffContextResponse | null
    compactSeedPromptText: string | null
    slashBatch: ReturnType<typeof analyzeCustomerBatchSlashIsolation>
    collaborationMode: CollaborationMode
    effectiveSlashDirective: { command: WatchDirectiveSlashCommand; focusText?: string } | null
    entitlementNotice: string | null
    injectedPlatformReplies: PendingPlatformReplyItem[]
    injectedMeshItems: PendingMeshInboxItem[]
    effectiveModel: string | undefined
  },
): Promise<{
  promptText: string
  promptFile: string
  effectiveEffort: string | undefined
  handoffContext: HandoffContextResponse | null
  uploadSoftHint: UploadSoftHintResult | null
  directoryIndexForPrompt: DirectoryIndex | null
  imContextEval: ReturnType<ImSenderContextTracker['evaluate']>
  workerActiveNow: boolean
  nextInjectedUserMemorySha256: string | null
  nextInjectedSpacesIndexVersion: string | null
}> {
  const {
    params,
    claimedProject,
    lane,
    syncResult,
    turnTempDir,
    currentConversationId,
    preloadedHandoffContext,
    compactSeedPromptText,
    slashBatch,
    collaborationMode,
    effectiveSlashDirective,
    entitlementNotice,
    injectedPlatformReplies,
    injectedMeshItems,
    effectiveModel,
  } = args
  const { project, state, reason, newCustomerEvents, targetSeq } = params

  // 2b. Prepare voice attachments (match across downloaded+skipped, transcode .webm/.mp4 -> .mp3)
  const voiceAttachments = await prepareVoiceAttachmentsForTurn({
    sandboxDir: turnTempDir ?? syncResult.sandboxDir,
    syncResult,
    newCustomerEvents,
    onWarn: (event, fields) => ctx.log('WARN', event, { projectId: project.id, ...fields }),
  })

  // 3. Build lane-specific prompt (fetch custom instructions, cold handoff memory, and IM contact in parallel!)
  const isColdHandoff =
    !preloadedHandoffContext &&
    !currentConversationId &&
    slashBatch.controlCommand?.command !== 'clear' &&
    (state.lastHandledSeq > 0 || (claimedProject.handoffSummarySeq ?? 0) > 0)
  const resolvedSender = !compactSeedPromptText
    ? resolveTurnSenderFromInputs({
        projectId: claimedProject.id,
        ownerSubject: claimedProject.subject,
        newCustomerEvents,
        meshItems: injectedMeshItems,
      })
    : null
  const [customInstructions, fetchedHandoffContext, matchedContact] = await Promise.all([
    loadCustomInstructions(ctx),
    isColdHandoff && typeof ctx.client.getHandoffContext === 'function'
      ? ctx.client
          .getHandoffContext(project.id)
          .then((res) => {
            if (res) {
              ctx.log('INFO', 'cold_handoff_context_loaded', {
                projectId: project.id,
                lane,
                sessionEpoch: res.sessionEpoch,
                summarySeq: res.handoffSummarySeq,
                recentTurns: res.recentTurns.length,
                spaceFiles: res.spaceManifest.length,
                unresolvedAnnotations: res.unresolvedAnnotations.length,
              })
            }
            return res
          })
          .catch((err) => {
            ctx.log('WARN', 'cold_handoff_context_failed', {
              projectId: project.id,
              lane,
              error: err instanceof Error ? err.message : String(err),
            })
            return null
          })
      : Promise.resolve(null),
    resolvedSender && ctx.client.baseUrl
      ? listBridgeImContacts(
          ctx.client,
          claimedProject.id,
          { contactUri: resolvedSender.senderUri, includeBlocked: true, limit: 1 },
          { fetchImpl: ctx.fetchImpl, requestTimeoutMs: 5_000 },
        )
          .then((res) => res.contacts[0] ?? null)
          .catch(() => null)
      : Promise.resolve(null),
  ])
  const handoffContext: HandoffContextResponse | null =
    preloadedHandoffContext ?? fetchedHandoffContext

  const isResumingSession = Boolean(currentConversationId)
  // Resolve read-only USER_MEMORY (<=4KB, version-gated on warm resume) and Main spaces-index in parallel
  const [resolvedUserMemory, resolvedSpacesIndex] = compactSeedPromptText
    ? [
        { userMemory: null, nextSha256: state.lastInjectedUserMemorySha256 ?? null },
        { spacesIndex: null, changed: false, nextVersion: state.lastInjectedSpacesIndexVersion ?? null },
      ]
    : await Promise.all([
        resolveUserMemoryForFrontdeskTurn({
          client: ctx.client,
          projectId: project.id,
          syncResult,
          handoffContext,
          isResuming: isResumingSession,
          lastInjectedUserMemorySha256: state.lastInjectedUserMemorySha256 ?? null,
        }),
        resolveSpacesIndexForMainTurn({
          client: ctx.client,
          project: claimedProject,
          isResuming: isResumingSession,
          lastInjectedSpacesIndexVersion: state.lastInjectedSpacesIndexVersion ?? null,
        }),
      ])

  let promptText: string
  let promptFile: string
  const workerActiveNow = ctx.getProjectActiveWorkerCount(project.id) > 0
  const shouldEvaluateUploadSoftHint =
    !compactSeedPromptText &&
    slashBatch.controlCommand?.command !== 'clear' &&
    reason !== 'platform_reply' &&
    reason !== 'mesh_event' &&
    !(claimedProject.workflowMode === 'consult' && !claimedProject.uploadUnlocked)
  const isFastGreeting =
    !compactSeedPromptText &&
    isTrivialGreetingTurn({
      reason,
      newCustomerEvents,
      syncResult,
      slashDirective: effectiveSlashDirective,
      platformReplies: injectedPlatformReplies,
      meshItems: injectedMeshItems,
      voiceAttachments,
    })
  const candidateDirectoryIndex = syncResult.directoryIndex ?? null
  const shouldAttachDirectoryIndex =
    shouldEvaluateUploadSoftHint &&
    !isFastGreeting &&
    candidateDirectoryIndex !== null &&
    candidateDirectoryIndex.totalFiles > 0 &&
    (!isResumingSession ||
      candidateDirectoryIndex.filesSignature !== (state.lastIndexedFilesSignature ?? null))
  const directoryIndexForPrompt: DirectoryIndex | null = shouldAttachDirectoryIndex
    ? candidateDirectoryIndex
    : null
  if (directoryIndexForPrompt) {
    ctx.log('INFO', 'directory_index_attached', {
      projectId: project.id,
      lane,
      totalFiles: directoryIndexForPrompt.totalFiles,
      filesSignature: directoryIndexForPrompt.filesSignature,
      exactDuplicateGroups: directoryIndexForPrompt.exactDuplicates.groupCount,
      versionClusters: directoryIndexForPrompt.versionClusters.clusterCount,
      flaggedCount: directoryIndexForPrompt.flaggedNonDocOrLarge.totalFlaggedCount,
    })
  }
  const uploadSoftHint: UploadSoftHintResult | null = shouldEvaluateUploadSoftHint
    ? detectUploadSoftHint({
        syncResult,
        watchState: state,
        newCustomerEvents,
      })
    : null
  if (uploadSoftHint?.triggered) {
    ctx.log('INFO', 'upload_soft_hint_attached', {
      projectId: project.id,
      lane,
      flatNewCount: uploadSoftHint.flatNewCount,
      newUploadCount: uploadSoftHint.newCustomerUploadCount,
      messyClusterCount: uploadSoftHint.messyClusterCount,
      hasCanonicalReadme: uploadSoftHint.hasCanonicalReadme,
    })
  }

  let imContextEval: ReturnType<ImSenderContextTracker['evaluate']> = null
  if (resolvedSender) {
    const senderCtx = buildImSenderContextFromContact(resolvedSender, matchedContact)
    imContextEval = ctx.imContextTracker.evaluate({
      projectId: claimedProject.id,
      isResuming: Boolean(currentConversationId),
      context: senderCtx,
      extraSecrets: ctx.secretsToRedact,
    })
  }

  if (compactSeedPromptText) {
    promptText = compactSeedPromptText
    promptFile = path.join(
      syncResult.sandboxDir,
      lane === 'frontdesk' ? FRONTDESK_PROMPT_FILENAME : WATCH_PROMPT_FILENAME,
    )
  } else if (lane === 'frontdesk') {
    const studioStatus = await readStudioStatus(syncResult.sandboxDir)
    promptText = buildFrontdeskPrompt({
      container: ctx.rt.containerCache,
      agentProfile: ctx.rt.agentProfileCache,
      project: claimedProject,
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      reason,
      newCustomerEvents,
      conversationId: currentConversationId,
      priorHandledSeq: state.lastHandledSeq,
      studioStatus,
      workerRunningNow: workerActiveNow,
      customInstructions,
      collaborationMode,
      slashDirective: effectiveSlashDirective,
      voiceAttachments,
      handoffContext,
      userMemory: resolvedUserMemory.userMemory,
      spacesIndex: resolvedSpacesIndex.spacesIndex,
      spacesIndexChanged: resolvedSpacesIndex.changed,
      platformReplies: injectedPlatformReplies,
      meshItems: injectedMeshItems,
      uploadSoftHint,
      directoryIndex: directoryIndexForPrompt,
      entitlementNotice,
      imSenderContext: imContextEval?.block ?? null,
      model: effectiveModel,
    })
    promptFile = path.join(syncResult.sandboxDir, FRONTDESK_PROMPT_FILENAME)
  } else {
    promptText = buildWatchPrompt({
      container: ctx.rt.containerCache,
      project: claimedProject,
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      reason,
      newCustomerEvents,
      conversationId: currentConversationId,
      priorHandledSeq: state.lastHandledSeq,
      customInstructions,
      collaborationMode,
      slashDirective: effectiveSlashDirective,
      voiceAttachments,
      handoffContext,
      userMemory: resolvedUserMemory.userMemory,
      spacesIndex: resolvedSpacesIndex.spacesIndex,
      spacesIndexChanged: resolvedSpacesIndex.changed,
      platformReplies: injectedPlatformReplies,
      meshItems: injectedMeshItems,
      uploadSoftHint,
      directoryIndex: directoryIndexForPrompt,
      entitlementNotice,
      imSenderContext: imContextEval?.block ?? null,
      model: effectiveModel,
    })
    promptFile = path.join(syncResult.sandboxDir, WATCH_PROMPT_FILENAME)
  }
  await writeFile(promptFile, promptText, 'utf8')

  const effectiveEffort = resolveLaneEffort(
    {
      ...ctx.config,
      frontdeskModel: ctx.rt.effectiveFrontdeskModel,
      workerModel: ctx.rt.effectiveWorkerModel,
    },
    {
      project: claimedProject,
      sandboxDir: syncResult.sandboxDir,
      promptFile,
      promptText,
      conversationId: currentConversationId,
      reason,
      lane,
      model: effectiveModel,
      newCustomerEvents,
      lastEventSeq: targetSeq,
      signal: new AbortController().signal,
    },
  )

  return {
    promptText,
    promptFile,
    effectiveEffort,
    handoffContext,
    uploadSoftHint,
    directoryIndexForPrompt,
    imContextEval,
    workerActiveNow,
    nextInjectedUserMemorySha256: resolvedUserMemory.nextSha256,
    nextInjectedSpacesIndexVersion: resolvedSpacesIndex.nextVersion,
  }
}
