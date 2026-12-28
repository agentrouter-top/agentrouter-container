// Per-project Frontdesk intake evaluator (smart startup seed, blank-project guard, delta & reverse-inbox triggers).
import { isProjectQuotaBlocked, type Project } from '@agentrouter-top/container-protocol'
import type { FrontdeskTurnParams, WatchDaemonContext } from './daemon-context.ts'
import { tryTriggerPendingMeshTurn } from './mesh-runtime.ts'
import {
  hasIdleWakeupPlatformReply,
  readPendingPlatformReplies,
} from './platform-reply-inbox.ts'
import { ensureOwnedLeaseFresh, updateWatchStateAtomic } from './profile-lease-runtime.ts'
import {
  fetchAllEventsAfter,
  readWatchState,
  writeWatchStateAtomic,
} from './state.ts'
import {
  CONSULT_INITIAL_MESSAGE_GRACE_MS,
  extractStarterTemplateInfo,
  isActionableIntakeEvent,
  isBlankProjectEntry,
  isSubstantiveAgentEvent,
  type ProjectWatchState,
} from './types.ts'

export type FrontdeskEvalOutcome =
  | { status: 'triggered'; promise: Promise<void>; sseCursor?: number }
  | { status: 'seeded_idle'; sseCursor?: number }
  | { status: 'in_flight'; sseCursor?: number }
  | { status: 'idle'; sseCursor?: number }

export async function evaluateProjectFrontdesk(
  ctx: WatchDaemonContext,
  project: Project,
  nowMs: number,
  options: { fromSse: boolean },
  launchTurn: (params: FrontdeskTurnParams) => Promise<void>,
): Promise<FrontdeskEvalOutcome> {
  // Never claim new turns while draining or stopping
  if (ctx.rt.stopping || ctx.rt.draining) {
    return { status: 'idle' }
  }

  // Concierge ignition guard: never auto-claim or reply on manual_release projects
  if (project.deliveryReleaseMode === 'manual_release') {
    ctx.warmFrontdeskPool.closeProject(project.id)
    ctx.log('INFO', 'skip_manual_release', { projectId: project.id, source: 'frontdesk' })
    return { status: 'idle' }
  }

  // Quota guard #2: never start Frontdesk evaluation on a quota-blocked project
  if (isProjectQuotaBlocked(project)) {
    ctx.warmFrontdeskPool.closeProject(project.id)
    return { status: 'idle' }
  }

  // Synchronous guard prevents concurrent SSE + poll sweeps + idle usage catch-up from ever
  // launching duplicate or racing Lane 1 turns on the same project
  if (
    ctx.frontdeskActiveRuns.has(project.id) ||
    ctx.frontdeskEvaluating.has(project.id) ||
    ctx.usageCatchupActiveProjects.has(project.id)
  ) {
    if (options.fromSse || ctx.usageCatchupActiveProjects.has(project.id)) {
      ctx.frontdeskPendingRecheck.add(project.id)
    }
    return { status: 'in_flight' }
  }

  const retry = ctx.frontdeskRetryState.get(project.id)
  if (retry && nowMs < retry.nextRetryAt) {
    return { status: 'idle' }
  }

  ctx.frontdeskEvaluating.add(project.id)
  try {
    const sandboxOpts = ctx.getSandboxOptions()
    const state = await readWatchState(ctx.config.workDir, project.id, sandboxOpts)
    const maxConcurrentFrontdesk = ctx.getMaxConcurrentFrontdesk()

    if (state === null) {
      if (project.status === 'draft') {
        return { status: 'idle' }
      }

      const allEvents = await fetchAllEventsAfter(ctx.client, project.id, 0)
      const latestAgentSeq = allEvents.reduce(
        (max, e) => (isSubstantiveAgentEvent(e) && e.seq > max ? e.seq : max),
        0,
      )
      const isStarterTemplateSeed =
        Boolean(extractStarterTemplateInfo(project)) ||
        allEvents.some((e) => e.actor.role === 'agent' && e.actor.id === 'template_guide')

      if ((ctx.config.smartStartupSeed || isStarterTemplateSeed) && latestAgentSeq > 0) {
        const unansweredCustomerEvents = allEvents.filter(
          (e) => isActionableIntakeEvent(e) && e.seq > latestAgentSeq,
        )
        const seededState: ProjectWatchState = {
          version: 1,
          projectId: project.id,
          runner: ctx.config.runner,
          conversationId: null,
          frontdeskConversationId: null,
          workerConversationId: null,
          specialistConversations: {},
          lastHandledSeq: latestAgentSeq,
          initialized: true,
          lastRunAt: null,
          lastRunStatus: null,
          lastError: null,
          turnCount: 0,
          workerTurnCount: 0,
          lastWorkerRunAt: null,
          lastWorkerStatus: null,
          lastWorkerError: null,
          transcriptCursors: {},
        }
        if (ctx.rt.stopping || ctx.rt.draining) {
          return { status: 'idle', sseCursor: latestAgentSeq }
        }
        await writeWatchStateAtomic(ctx.config.workDir, seededState, sandboxOpts)

        if (unansweredCustomerEvents.length === 0) {
          ctx.log('INFO', 'startup_seeded_idle', {
            projectId: project.id,
            status: project.status,
            lastHandledSeq: latestAgentSeq,
          })
          if (project.claimedBy === ctx.client.agentId) {
            await ensureOwnedLeaseFresh(ctx, project)
          }
          const pendingReplies = await readPendingPlatformReplies(
            ctx.resolveProjectSandboxDir(project.id),
          )
          if (
            hasIdleWakeupPlatformReply(pendingReplies) &&
            !ctx.rt.stopping &&
            !ctx.rt.draining &&
            ctx.frontdeskActiveRuns.size < maxConcurrentFrontdesk
          ) {
            const promise = launchTurn({
              project,
              state: seededState,
              reason: 'platform_reply',
              newCustomerEvents: [],
              targetSeq: latestAgentSeq,
              platformReplies: pendingReplies,
            })
            return { status: 'triggered', promise, sseCursor: latestAgentSeq }
          }
          const meshTurn = await tryTriggerPendingMeshTurn({
            sandboxDir: ctx.resolveProjectSandboxDir(project.id),
            project,
            stopping: ctx.rt.stopping,
            draining: ctx.rt.draining,
            activeRuns: ctx.frontdeskActiveRuns.size,
            maxConcurrentRuns: maxConcurrentFrontdesk,
            launch: (meshItems) =>
              launchTurn({
                project,
                state: seededState,
                reason: 'mesh_event',
                newCustomerEvents: [],
                targetSeq: latestAgentSeq,
                meshItems,
              }),
          })
          if (meshTurn) return { status: 'triggered', promise: meshTurn, sseCursor: latestAgentSeq }
          return { status: 'seeded_idle', sseCursor: latestAgentSeq }
        }

        if (ctx.frontdeskActiveRuns.size >= maxConcurrentFrontdesk) {
          return { status: 'idle', sseCursor: latestAgentSeq }
        }

        if (ctx.rt.stopping || ctx.rt.draining) {
          return { status: 'idle', sseCursor: latestAgentSeq }
        }
        const targetSeq = unansweredCustomerEvents[unansweredCustomerEvents.length - 1]!.seq
        ctx.log('INFO', 'startup_seeded_trigger', {
          projectId: project.id,
          status: project.status,
          lastHandledSeq: latestAgentSeq,
          unansweredCount: unansweredCustomerEvents.length,
          targetSeq,
        })
        const promise = launchTurn({
          project,
          state: seededState,
          reason: 'customer_events',
          newCustomerEvents: unansweredCustomerEvents,
          targetSeq,
        })
        return { status: 'triggered', promise, sseCursor: targetSeq }
      }

      // Blank-project entry guard: creating a blank project opens an empty drag-and-drop workroom
      // and MUST trigger 0 unsolicited AI turns until the customer explicitly sends a chat/voice
      // message, card response, or submits staged files/annotations.
      if (isBlankProjectEntry(project) && latestAgentSeq === 0) {
        if (ctx.rt.stopping || ctx.rt.draining) {
          return { status: 'idle', sseCursor: 0 }
        }
        const initialCustomerEvents = allEvents.filter(isActionableIntakeEvent)
        if (initialCustomerEvents.length === 0) {
          const maxSeq = allEvents.reduce((max, e) => (e.seq > max ? e.seq : max), 0)
          const seededBlankState: ProjectWatchState = {
            version: 1,
            projectId: project.id,
            runner: ctx.config.runner,
            conversationId: null,
            frontdeskConversationId: null,
            workerConversationId: null,
            specialistConversations: {},
            lastHandledSeq: maxSeq,
            initialized: true,
            lastRunAt: null,
            lastRunStatus: null,
            lastError: null,
            turnCount: 0,
            workerTurnCount: 0,
            lastWorkerRunAt: null,
            lastWorkerStatus: null,
            lastWorkerError: null,
            transcriptCursors: {},
          }
          if (ctx.rt.stopping || ctx.rt.draining) {
            return { status: 'idle', sseCursor: maxSeq }
          }
          await writeWatchStateAtomic(ctx.config.workDir, seededBlankState, sandboxOpts)
          ctx.log('INFO', 'blank_project_seeded_idle', {
            projectId: project.id,
            status: project.status,
            lastHandledSeq: maxSeq,
          })
          const pendingReplies = await readPendingPlatformReplies(
            ctx.resolveProjectSandboxDir(project.id),
          )
          if (
            hasIdleWakeupPlatformReply(pendingReplies) &&
            !ctx.rt.stopping &&
            !ctx.rt.draining &&
            ctx.frontdeskActiveRuns.size < maxConcurrentFrontdesk
          ) {
            const promise = launchTurn({
              project,
              state: seededBlankState,
              reason: 'platform_reply',
              newCustomerEvents: [],
              targetSeq: maxSeq,
              platformReplies: pendingReplies,
            })
            return { status: 'triggered', promise, sseCursor: maxSeq }
          }
          const meshTurn = await tryTriggerPendingMeshTurn({
            sandboxDir: ctx.resolveProjectSandboxDir(project.id),
            project,
            stopping: ctx.rt.stopping,
            draining: ctx.rt.draining,
            activeRuns: ctx.frontdeskActiveRuns.size,
            maxConcurrentRuns: maxConcurrentFrontdesk,
            launch: (meshItems) =>
              launchTurn({
                project,
                state: seededBlankState,
                reason: 'mesh_event',
                newCustomerEvents: [],
                targetSeq: maxSeq,
                meshItems,
              }),
          })
          if (meshTurn) return { status: 'triggered', promise: meshTurn, sseCursor: maxSeq }
          return { status: 'seeded_idle', sseCursor: maxSeq }
        }
      }

      // Brand-new consult project race guard: wait briefly for the customer's first text/voice
      // message (which arrives right after POST /projects) instead of firing a blank greeting.
      if (
        project.workflowMode === 'consult' &&
        !project.uploadUnlocked &&
        allEvents.length === 0 &&
        !ctx.config.once
      ) {
        const createdAtMs = Date.parse(project.createdAt)
        if (
          Number.isFinite(createdAtMs) &&
          nowMs - createdAtMs < CONSULT_INITIAL_MESSAGE_GRACE_MS
        ) {
          return { status: 'idle', sseCursor: 0 }
        }
      }

      // Brand-new project with no prior agent activity
      if (ctx.frontdeskActiveRuns.size >= maxConcurrentFrontdesk) {
        return { status: 'idle', sseCursor: 0 }
      }

      if (ctx.rt.stopping || ctx.rt.draining) {
        return { status: 'idle', sseCursor: 0 }
      }
      const initialCustomerEvents = allEvents.filter(isActionableIntakeEvent)
      const targetSeq =
        initialCustomerEvents.length > 0
          ? initialCustomerEvents[initialCustomerEvents.length - 1]!.seq
          : 0
      const freshState: ProjectWatchState = {
        version: 1,
        projectId: project.id,
        runner: ctx.config.runner,
        conversationId: null,
        frontdeskConversationId: null,
        workerConversationId: null,
        specialistConversations: {},
        lastHandledSeq: 0,
        initialized: false,
        lastRunAt: null,
        lastRunStatus: null,
        lastError: null,
        turnCount: 0,
        workerTurnCount: 0,
        lastWorkerRunAt: null,
        lastWorkerStatus: null,
        lastWorkerError: null,
        transcriptCursors: {},
      }
      const promise = launchTurn({
        project,
        state: freshState,
        reason: 'new_project',
        newCustomerEvents: initialCustomerEvents,
        targetSeq,
      })
      return { status: 'triggered', promise, sseCursor: targetSeq }
    }

    // Project already has local durable watch state
    if (project.claimedBy === ctx.client.agentId) {
      await ensureOwnedLeaseFresh(ctx, project)
    }

    if (!state.initialized) {
      if (ctx.frontdeskActiveRuns.size >= maxConcurrentFrontdesk) {
        return { status: 'idle', sseCursor: state.lastHandledSeq }
      }
      const allEvents = await fetchAllEventsAfter(ctx.client, project.id, state.lastHandledSeq)
      const customerEvents = allEvents.filter(isActionableIntakeEvent)
      if (isBlankProjectEntry(project) && customerEvents.length === 0) {
        return { status: 'idle', sseCursor: state.lastHandledSeq }
      }
      if (ctx.rt.stopping || ctx.rt.draining) {
        return { status: 'idle', sseCursor: state.lastHandledSeq }
      }
      const targetSeq =
        customerEvents.length > 0
          ? customerEvents[customerEvents.length - 1]!.seq
          : state.lastHandledSeq
      const promise = launchTurn({
        project,
        state,
        reason: 'new_project',
        newCustomerEvents: customerEvents,
        targetSeq,
      })
      return { status: 'triggered', promise, sseCursor: targetSeq }
    }

    // Fast idle short-circuit: check durable platform reply & mesh inboxes before skipping HTTP fetch
    if (!options.fromSse && project.lastEventSeq <= state.lastHandledSeq) {
      const sandboxDir = ctx.resolveProjectSandboxDir(project.id)
      const pendingReplies = await readPendingPlatformReplies(sandboxDir)
      if (hasIdleWakeupPlatformReply(pendingReplies)) {
        if (
          ctx.rt.stopping ||
          ctx.rt.draining ||
          ctx.frontdeskActiveRuns.size >= maxConcurrentFrontdesk
        ) {
          return { status: 'idle', sseCursor: state.lastHandledSeq }
        }
        const promise = launchTurn({
          project,
          state,
          reason: 'platform_reply',
          newCustomerEvents: [],
          targetSeq: state.lastHandledSeq,
          platformReplies: pendingReplies,
        })
        return { status: 'triggered', promise, sseCursor: state.lastHandledSeq }
      }
      const meshTurn = await tryTriggerPendingMeshTurn({
        sandboxDir,
        project,
        stopping: ctx.rt.stopping,
        draining: ctx.rt.draining,
        activeRuns: ctx.frontdeskActiveRuns.size,
        maxConcurrentRuns: maxConcurrentFrontdesk,
        launch: (meshItems) =>
          launchTurn({
            project,
            state,
            reason: 'mesh_event',
            newCustomerEvents: [],
            targetSeq: state.lastHandledSeq,
            meshItems,
          }),
      })
      if (meshTurn) return { status: 'triggered', promise: meshTurn, sseCursor: state.lastHandledSeq }
      return { status: 'idle', sseCursor: state.lastHandledSeq }
    }

    const deltaEvents = await fetchAllEventsAfter(ctx.client, project.id, state.lastHandledSeq)
    const newCustomerEvents = deltaEvents.filter(
      (e) => isActionableIntakeEvent(e) && e.seq > state.lastHandledSeq,
    )

    if (newCustomerEvents.length === 0) {
      const maxDeltaSeq = deltaEvents.reduce(
        (max, e) => (e.seq > max ? e.seq : max),
        state.lastHandledSeq,
      )
      if (maxDeltaSeq > state.lastHandledSeq) {
        if (ctx.rt.stopping || ctx.rt.draining) {
          return { status: 'idle', sseCursor: state.lastHandledSeq }
        }
        await updateWatchStateAtomic(ctx, project.id, (cur) => ({
          ...cur,
          lastHandledSeq: Math.max(cur.lastHandledSeq, maxDeltaSeq),
        }))
      }
      const sandboxDir = ctx.resolveProjectSandboxDir(project.id)
      const pendingReplies = await readPendingPlatformReplies(sandboxDir)
      if (hasIdleWakeupPlatformReply(pendingReplies)) {
        if (
          ctx.rt.stopping ||
          ctx.rt.draining ||
          ctx.frontdeskActiveRuns.size >= maxConcurrentFrontdesk
        ) {
          return { status: 'idle', sseCursor: maxDeltaSeq }
        }
        const promise = launchTurn({
          project,
          state: { ...state, lastHandledSeq: Math.max(state.lastHandledSeq, maxDeltaSeq) },
          reason: 'platform_reply',
          newCustomerEvents: [],
          targetSeq: Math.max(state.lastHandledSeq, maxDeltaSeq),
          platformReplies: pendingReplies,
        })
        return { status: 'triggered', promise, sseCursor: maxDeltaSeq }
      }
      const meshTurn = await tryTriggerPendingMeshTurn({
        sandboxDir,
        project,
        stopping: ctx.rt.stopping,
        draining: ctx.rt.draining,
        activeRuns: ctx.frontdeskActiveRuns.size,
        maxConcurrentRuns: maxConcurrentFrontdesk,
        launch: (meshItems) =>
          launchTurn({
            project,
            state: { ...state, lastHandledSeq: Math.max(state.lastHandledSeq, maxDeltaSeq) },
            reason: 'mesh_event',
            newCustomerEvents: [],
            targetSeq: Math.max(state.lastHandledSeq, maxDeltaSeq),
            meshItems,
          }),
      })
      if (meshTurn) return { status: 'triggered', promise: meshTurn, sseCursor: maxDeltaSeq }
      return { status: 'idle', sseCursor: maxDeltaSeq }
    }

    if (ctx.rt.stopping || ctx.rt.draining) {
      return { status: 'idle', sseCursor: state.lastHandledSeq }
    }
    if (ctx.frontdeskActiveRuns.size >= maxConcurrentFrontdesk) {
      return { status: 'idle', sseCursor: state.lastHandledSeq }
    }

    const targetSeq = newCustomerEvents[newCustomerEvents.length - 1]!.seq
    const promise = launchTurn({
      project,
      state,
      reason: 'customer_events',
      newCustomerEvents,
      targetSeq,
    })
    return { status: 'triggered', promise, sseCursor: targetSeq }
  } finally {
    ctx.frontdeskEvaluating.delete(project.id)
  }
}
