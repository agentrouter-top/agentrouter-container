// Multi-specialist runtime state tracking, structured studio status, swarm relay wiring & coordinator receipts.
import type {
  CliStreamProfile,
  CoordinatorReceiptStage,
  Project,
} from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from '../client.ts'
import {
  TurnEdgeBudget,
  filterOutboundTurnEvent,
  filterStudioStatusUpdate,
} from '../edge-filter.ts'
import type { ProjectTeamRuntimeState, WatchDaemonContext } from './daemon-context.ts'
import { sanitizeWatchCustomerSummary } from './prompt-safety.ts'
import { SwarmBoardRelay, type SwarmBoardTeamEventSink } from './swarm-board-relay.ts'
import {
  findAssemblerSpecialistProfile,
  hasConfiguredAgentProfile,
  resolveCoordinatorLabel,
  resolveTeamSpecialists,
  type CollaborationMode,
  type WatchLane,
} from './types.ts'

export function getSpecialistLabel(ctx: WatchDaemonContext, roleId: string): string {
  const roster = resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache)
  const found = roster.find((s) => s.id === roleId)
  if (found) return found.label
  if (roleId === 'assembler') {
    return findAssemblerSpecialistProfile(roster).label
  }
  return roleId
}

export function isQaRole(ctx: WatchDaemonContext, roleId: string | undefined): boolean {
  if (!roleId) return false
  const roster = resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache)
  return roster.some((s) => s.id === roleId && s.canChallenge)
}

export function getOrInitProjectTeamState(
  ctx: WatchDaemonContext,
  projectId: string,
): ProjectTeamRuntimeState {
  let teamState = ctx.teamRuntimeStates.get(projectId)
  if (!teamState) {
    teamState = {
      waveId: null,
      phase: 'executing',
      summary: null,
      startedAt: null,
      totalJobs: 0,
      completedJobs: 0,
      rejectedCount: 0,
      specialists: new Map(),
    }
    ctx.teamRuntimeStates.set(projectId, teamState)
  }
  if (hasConfiguredAgentProfile(ctx.rt.containerCache, ctx.rt.agentProfileCache)) {
    const roster = resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache)
    for (const spec of roster) {
      if (!teamState.specialists.has(spec.id)) {
        teamState.specialists.set(spec.id, {
          role: spec.id,
          label: spec.label,
          state: 'idle',
        })
      }
    }
  }
  return teamState
}

export async function emitStructuredStudioStatus(
  ctx: WatchDaemonContext,
  projectId: string,
  opts: {
    state?: 'idle' | 'running'
    taskType?: string | null
    summary?: string | null
    startedAt?: string | null
    coordinatorStage?: CoordinatorReceiptStage | null
    lane?: WatchLane
    budget?: TurnEdgeBudget
  } = {},
): Promise<void> {
  if (typeof ctx.client.updateStudioStatus !== 'function') return
  const teamState = getOrInitProjectTeamState(ctx, projectId)
  const activeWorkerCount = ctx.getProjectActiveWorkerCount(projectId)
  const anySpecialistBusy = [...teamState.specialists.values()].some(
    (s) =>
      s.state === 'queued' ||
      s.state === 'working' ||
      s.state === 'reviewing' ||
      s.state === 'rejected' ||
      s.state === 'revising',
  )
  const computedState =
    opts.state ?? (activeWorkerCount > 0 || anySpecialistBusy ? 'running' : 'idle')
  const now = new Date().toISOString()
  const roster = resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache)
  const cleanWaveSummary = sanitizeWatchCustomerSummary(teamState.summary, undefined, roster)
  const rawTopSummary =
    opts.summary !== undefined
      ? opts.summary
      : computedState === 'running'
        ? teamState.summary
        : null
  const cleanTopSummary = rawTopSummary
    ? sanitizeWatchCustomerSummary(rawTopSummary, undefined, roster)
    : null
  const sanitizedSpecialists = [...teamState.specialists.values()].map((spec) => ({
    ...spec,
    ...(spec.summary
      ? { summary: sanitizeWatchCustomerSummary(spec.summary, spec.label, roster) }
      : {}),
  }))

  const payload: Parameters<AgentBridgeClient['updateStudioStatus']>[1] = {
    state: computedState,
    taskType:
      opts.taskType !== undefined ? opts.taskType : computedState === 'running' ? 'custom' : null,
    summary: cleanTopSummary || (computedState === 'running' ? '正在协同处理中' : null),
    startedAt:
      opts.startedAt !== undefined
        ? opts.startedAt
        : computedState === 'running'
          ? (teamState.startedAt ?? now)
          : null,
    ...(opts.coordinatorStage !== undefined ? { coordinatorStage: opts.coordinatorStage } : {}),
    ...(teamState.waveId
      ? {
          activeWave: {
            waveId: teamState.waveId,
            phase: teamState.phase,
            ...(cleanWaveSummary ? { summary: cleanWaveSummary.slice(0, 500) } : {}),
            ...(teamState.startedAt ? { startedAt: teamState.startedAt } : {}),
            updatedAt: now,
            totalJobs: teamState.totalJobs,
            completedJobs: teamState.completedJobs,
            rejectedCount: teamState.rejectedCount,
          },
        }
      : {}),
    ...(sanitizedSpecialists.length > 0 ? { specialists: sanitizedSpecialists } : {}),
  }

  const profile = ctx.getEffectiveCliStreamProfile()
  const budget = opts.budget ?? ctx.resolveProjectTurnBudget(projectId, opts.lane)
  const prevSaved = budget.bytesSaved
  const filtered = filterStudioStatusUpdate(payload, profile, budget, {
    secrets: ctx.secretsToRedact,
  })
  ctx.rt.cumulativeEdgeFilteredBytesSaved += Math.max(0, budget.bytesSaved - prevSaved)
  if (!filtered) return

  await ctx.client.updateStudioStatus(projectId, filtered).catch(() => {})
}

export function createSwarmBoardSink(
  ctx: WatchDaemonContext,
  projectId: string,
  turnBudget: TurnEdgeBudget,
): SwarmBoardTeamEventSink {
  const rawClient = ctx.client as AgentBridgeClient & Partial<SwarmBoardTeamEventSink>
  return {
    ...(typeof rawClient.postTeamEvent === 'function'
      ? {
          postTeamEvent: (pid, event) => rawClient.postTeamEvent!(pid, event),
        }
      : {}),
    postEvent: async (pid, input) => {
      if (typeof ctx.client.postEvent !== 'function') return
      await ctx.client.postEvent(pid, input)
    },
    updateStudioStatus: async (pid, input) => {
      if (typeof ctx.client.updateStudioStatus !== 'function') return
      if (input.specialists && input.specialists.length > 0) {
        await ctx.client.updateStudioStatus(pid, input)
        return
      }
      await emitStructuredStudioStatus(ctx, pid, {
        state: input.state,
        taskType: input.taskType,
        summary: input.summary,
        startedAt: input.startedAt,
        budget: turnBudget,
      })
    },
  }
}

export function ensureSwarmBoardRelayAttached(
  ctx: WatchDaemonContext,
  params: {
    projectId: string
    conversationId: string
    collaborationMode: CollaborationMode
    streamProfile: CliStreamProfile
    turnBudget: TurnEdgeBudget
    forceAttach?: boolean
    knownFileNames?: ReadonlyMap<string, string>
    turnKey?: string
    coordinatorModel?: string | null
  },
): SwarmBoardRelay | null {
  if (params.collaborationMode !== 'swarm' && !params.forceAttach) return null
  const cleanConvId = params.conversationId.trim()
  if (!cleanConvId) return null
  const key = `${params.projectId}:${cleanConvId}`
  const existing = ctx.activeSwarmRelays.get(key)
  if (existing) return existing

  try {
    const relay = new SwarmBoardRelay({
      projectId: params.projectId,
      conversationId: cleanConvId,
      client: createSwarmBoardSink(ctx, params.projectId, params.turnBudget),
      cliStreamProfile: params.streamProfile,
      turnBudget: params.turnBudget,
      secrets: ctx.secretsToRedact,
      specialists: resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache),
      ...(params.knownFileNames ? { knownFileNames: params.knownFileNames } : {}),
      ...(params.turnKey ? { turnKey: params.turnKey } : {}),
      ...(params.coordinatorModel ? { coordinatorModel: params.coordinatorModel } : {}),
      collaborationMode: 'swarm',
      onLog: (level, event, fields) => ctx.log(level, event, fields),
    })
    ctx.activeSwarmRelays.set(key, relay)
    relay.start()
    return relay
  } catch (err) {
    ctx.log('WARN', 'swarm_board_relay_attach_failed', {
      projectId: params.projectId,
      conversationId: cleanConvId,
      error: err instanceof Error ? err.message.slice(0, 160) : String(err),
    })
    return null
  }
}

export async function detachSwarmBoardRelaysForTurn(
  ctx: WatchDaemonContext,
  relays: readonly SwarmBoardRelay[],
  turnBudget: TurnEdgeBudget,
): Promise<void> {
  const prevSaved = turnBudget.bytesSaved
  for (const relay of relays) {
    const key = `${relay.projectId}:${relay.conversationId}`
    if (ctx.activeSwarmRelays.get(key) === relay) {
      ctx.activeSwarmRelays.delete(key)
    }
    await relay.stop().catch(() => {})
  }
  ctx.rt.cumulativeEdgeFilteredBytesSaved += Math.max(0, turnBudget.bytesSaved - prevSaved)
}

export async function postTeamEventGuarded(
  ctx: WatchDaemonContext,
  projectId: string,
  input: Parameters<AgentBridgeClient['postEvent']>[1],
  budget?: TurnEdgeBudget,
): Promise<void> {
  if (typeof ctx.client.postEvent !== 'function') return
  const profile = ctx.getEffectiveCliStreamProfile()
  const laneHint = 'lane' in input.payload ? input.payload.lane : undefined
  const activeBudget = budget ?? ctx.resolveProjectTurnBudget(projectId, laneHint)
  const prevSaved = activeBudget.bytesSaved
  const filtered = filterOutboundTurnEvent(input, profile, activeBudget, {
    secrets: ctx.secretsToRedact,
  })
  ctx.rt.cumulativeEdgeFilteredBytesSaved += Math.max(0, activeBudget.bytesSaved - prevSaved)
  if (!filtered) return
  await ctx.client.postEvent(projectId, filtered).catch(() => {})
}

export async function emitCoordinatorStage(
  ctx: WatchDaemonContext,
  params: {
    project: Project
    stage: CoordinatorReceiptStage
    replyToSeq: number
    summary: string
    specialistCount?: number
    waveId?: string
    lane: WatchLane
    budget?: TurnEdgeBudget
  },
): Promise<void> {
  const activeWorkerCount = ctx.getProjectActiveWorkerCount(params.project.id)
  const teamState = getOrInitProjectTeamState(ctx, params.project.id)
  const keepRunning = activeWorkerCount > 0 || params.project.studioStatus?.state === 'running'
  const cleanSummary = sanitizeWatchCustomerSummary(params.summary) || params.summary
  await emitStructuredStudioStatus(ctx, params.project.id, {
    state: keepRunning ? 'running' : 'idle',
    taskType: keepRunning ? (params.project.studioStatus?.taskType ?? 'custom') : null,
    summary: keepRunning
      ? (teamState.summary ?? params.project.studioStatus?.summary ?? null)
      : null,
    startedAt: keepRunning
      ? (teamState.startedAt ?? params.project.studioStatus?.startedAt ?? null)
      : null,
    coordinatorStage: params.stage,
    lane: params.lane,
    budget: params.budget,
  })

  if (!ctx.emitCoordinatorReceipts) return

  const coordinatorLabel = resolveCoordinatorLabel(ctx.rt.containerCache, ctx.rt.agentProfileCache)
  const assemblerProfile = findAssemblerSpecialistProfile(
    resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache),
  )

  await postTeamEventGuarded(
    ctx,
    params.project.id,
    {
      idempotencyKey: `rcpt:${params.stage}:${params.project.id}:${params.replyToSeq}`,
      actor: {
        name: coordinatorLabel,
        agentRole: assemblerProfile.id,
        agentLabel: coordinatorLabel,
        ...(params.waveId ? { waveId: params.waveId } : {}),
      },
      payload: {
        kind: 'coordinator_receipt',
        stage: params.stage,
        ...(params.replyToSeq > 0 ? { replyToSeq: params.replyToSeq } : {}),
        summary: cleanSummary,
        ...(params.specialistCount !== undefined
          ? { specialistCount: params.specialistCount }
          : {}),
        ...(params.waveId ? { waveId: params.waveId } : {}),
        lane: params.lane === 'single' ? 'frontdesk' : params.lane,
      },
    },
    params.budget,
  )
}
