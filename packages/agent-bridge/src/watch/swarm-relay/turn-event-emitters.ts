// Serialized outbound event dispatcher for LiveTurnActivityRelay.
// Enforces L0 drop rules, TurnEdgeBudget accounting, and optional protocol event projection.
import type { CliStreamProfile, PostAgentEventInput } from '@agentrouter-top/container-protocol'
import {
  type TurnEdgeBudget,
  filterOutboundTurnEvent,
  filterStudioStatusUpdate,
  utf8JsonBytes,
} from '../../edge-filter.ts'
import { mapCliActionToAgentEvent, mapCliThoughtToAgentEvent } from '../cli-stream-telemetry.ts'
import {
  mapBackgroundTasksToAgentEvent,
  mapBackgroundTasksToStudioStatus,
  mapProcessEventToAgentEvent,
} from '../live-process-telemetry.ts'
import { mapTurnTraceToAgentEvent, type TurnTraceWirePayload } from '../turn-trace-compactor.ts'
import type {
  CliActionEvent,
  CliThoughtEvent,
  CollaborationMode,
  ProcessLifecycleEvent,
  WorkerActivityEvent,
} from '../types.ts'
import type {
  SwarmBoardRelayEvent,
  SwarmBoardTeamEventSink,
  SwarmRelayLogger,
  ToolActivityStep,
} from './types.ts'

export interface LiveTurnEventDispatcherOptions {
  projectId: string
  turnId: string
  client: SwarmBoardTeamEventSink
  agentRole: string
  agentLabel: string
  lane: 'frontdesk' | 'worker'
  collaborationMode: CollaborationMode
  cliStreamProfile: CliStreamProfile
  turnBudget: TurnEdgeBudget
  secrets: readonly string[]
  emitProtocolEvents: boolean
  emitWakeupAsProjectEvent: boolean
  getActiveStepsCount: () => number
  onLog?: SwarmRelayLogger
}

export class LiveTurnEventDispatcher {
  private readonly projectId: string
  private readonly turnId: string
  private readonly client: SwarmBoardTeamEventSink
  private readonly agentRole: string
  private readonly agentLabel: string
  private readonly lane: 'frontdesk' | 'worker'
  private readonly collaborationMode: CollaborationMode
  private readonly cliStreamProfile: CliStreamProfile
  private readonly turnBudget: TurnEdgeBudget
  private readonly secrets: readonly string[]
  private readonly emitProtocolEvents: boolean
  private readonly emitWakeupAsProjectEvent: boolean
  private readonly getActiveStepsCount: () => number
  private readonly onLog?: SwarmRelayLogger

  private emitChain: Promise<void> = Promise.resolve()
  private emittedStepsCount = 0
  private thoughtEmitTick = 0
  private bgEmitSeq = 0
  private traceEmitSeq = 0

  constructor(options: LiveTurnEventDispatcherOptions) {
    this.projectId = options.projectId
    this.turnId = options.turnId
    this.client = options.client
    this.agentRole = options.agentRole
    this.agentLabel = options.agentLabel
    this.lane = options.lane
    this.collaborationMode = options.collaborationMode
    this.cliStreamProfile = options.cliStreamProfile
    this.turnBudget = options.turnBudget
    this.secrets = options.secrets
    this.emitProtocolEvents = options.emitProtocolEvents
    this.emitWakeupAsProjectEvent = options.emitWakeupAsProjectEvent
    this.getActiveStepsCount = options.getActiveStepsCount
    this.onLog = options.onLog
  }

  getEmittedStepsCount(): number {
    return this.emittedStepsCount
  }

  waitForEmitChain(): Promise<void> {
    return this.emitChain
  }

  enqueueWakeup(step: ToolActivityStep): void {
    if (this.emitWakeupAsProjectEvent || typeof this.client.postTeamEvent === 'function') {
      this.enqueueStep(step, this.emitWakeupAsProjectEvent)
      return
    }
    if (!this.emitProtocolEvents || typeof this.client.updateStudioStatus !== 'function') {
      return
    }
    this.emitChain = this.emitChain
      .then(async () => {
        if (this.cliStreamProfile.tier === 'L0') {
          this.turnBudget.recordSaved(utf8JsonBytes(step))
          return
        }
        const filtered = filterStudioStatusUpdate(
          {
            state: 'running',
            taskType: this.collaborationMode,
            summary: step.label,
            startedAt: step.startedAt,
          },
          this.cliStreamProfile,
          this.turnBudget,
          { secrets: this.secrets },
        )
        if (filtered) {
          await this.client.updateStudioStatus!(this.projectId, filtered).catch(() => {})
          this.emittedStepsCount += 1
        }
      })
      .catch(() => {})
  }

  enqueueStep(step: ToolActivityStep, emitToProtocol: boolean): void {
    this.emitChain = this.emitChain
      .then(() => this.emitStep(step, emitToProtocol))
      .catch(() => {})
  }

  enqueueThought(event: CliThoughtEvent): void {
    this.emitChain = this.emitChain
      .then(() => this.emitCliThought(event))
      .catch(() => {})
  }

  enqueueAction(event: CliActionEvent): void {
    this.emitChain = this.emitChain
      .then(() => this.emitCliAction(event))
      .catch(() => {})
  }

  enqueueProcess(event: ProcessLifecycleEvent, emitToProtocol: boolean): void {
    this.emitChain = this.emitChain
      .then(() => this.emitProcessEvent(event, emitToProtocol))
      .catch(() => {})
  }

  enqueueBackgroundTasks(event: WorkerActivityEvent): void {
    this.emitChain = this.emitChain
      .then(() => this.emitBackgroundTasks(event))
      .catch(() => {})
  }

  enqueueTurnTrace(payload: TurnTraceWirePayload, final: boolean): void {
    this.emitChain = this.emitChain
      .then(() => this.emitTurnTrace(payload, final))
      .catch(() => {})
  }

  private async emitTurnTrace(payload: TurnTraceWirePayload, final: boolean): Promise<void> {
    if (this.cliStreamProfile.tier === 'L0') {
      this.turnBudget.recordSaved(utf8JsonBytes(payload))
      return
    }

    const wrapped: SwarmBoardRelayEvent = {
      kind: 'turn_trace',
      projectId: this.projectId,
      turnId: this.turnId,
      payload,
    }
    if (typeof this.client.postTeamEvent === 'function') {
      const isSettledTrace =
        final || !payload.rows.some((r) => r.status === 'running' || r.status === 'waiting')
      if (isSettledTrace) {
        this.turnBudget.recordAlwaysAllowed(wrapped)
      } else if (!this.turnBudget.tryConsume(wrapped)) {
        return
      }
      try {
        await this.client.postTeamEvent(this.projectId, wrapped)
        this.emittedStepsCount += 1
      } catch (err) {
        this.onLog?.('WARN', 'turn_trace_post_team_event_failed', {
          projectId: this.projectId,
          error: err instanceof Error ? err.message.slice(0, 120) : String(err),
        })
      }
    }

    if (this.emitProtocolEvents && typeof this.client.postEvent === 'function') {
      const mapped = mapTurnTraceToAgentEvent(payload, {
        projectId: this.projectId,
        turnId: this.turnId,
        agentRole: this.agentRole,
        agentLabel: this.agentLabel,
        lane: this.lane,
        emitSeq: ++this.traceEmitSeq,
        final,
      })
      const filtered = filterOutboundTurnEvent(mapped, this.cliStreamProfile, this.turnBudget, {
        secrets: this.secrets,
      })
      if (filtered) {
        await this.client.postEvent(this.projectId, filtered).catch(() => {})
        this.emittedStepsCount += 1
      }
    }
  }

  private async emitProcessEvent(
    event: ProcessLifecycleEvent,
    emitToProtocol: boolean,
  ): Promise<void> {
    if (this.cliStreamProfile.tier === 'L0') {
      this.turnBudget.recordSaved(utf8JsonBytes(event))
      return
    }

    const wrapped: SwarmBoardRelayEvent = {
      kind: 'process_event',
      projectId: this.projectId,
      event,
    }
    if (typeof this.client.postTeamEvent === 'function') {
      if (!this.turnBudget.tryConsume(wrapped)) return
      try {
        await this.client.postTeamEvent(this.projectId, wrapped)
      } catch (err) {
        this.onLog?.('WARN', 'process_event_post_team_event_failed', {
          projectId: this.projectId,
          error: err instanceof Error ? err.message.slice(0, 120) : String(err),
        })
      }
    }

    if (emitToProtocol && this.emitProtocolEvents && typeof this.client.postEvent === 'function') {
      const mapped = mapProcessEventToAgentEvent(event, {
        projectId: this.projectId,
        agentRole: this.agentRole,
        agentLabel: this.agentLabel,
        lane: this.lane,
      })
      const filtered = filterOutboundTurnEvent(mapped, this.cliStreamProfile, this.turnBudget, {
        secrets: this.secrets,
      })
      if (filtered) {
        await this.client.postEvent(this.projectId, filtered).catch(() => {})
      }
    }
  }

  private async emitBackgroundTasks(event: WorkerActivityEvent): Promise<void> {
    if (this.cliStreamProfile.tier === 'L0') {
      this.turnBudget.recordSaved(utf8JsonBytes(event))
      return
    }

    if (typeof this.client.postTeamEvent === 'function') {
      if (!this.turnBudget.tryConsume(event)) return
      try {
        await this.client.postTeamEvent(this.projectId, event)
      } catch (err) {
        this.onLog?.('WARN', 'background_tasks_post_team_event_failed', {
          projectId: this.projectId,
          error: err instanceof Error ? err.message.slice(0, 120) : String(err),
        })
      }
    }

    if (this.emitProtocolEvents) {
      if (typeof this.client.postEvent === 'function') {
        const mapped = mapBackgroundTasksToAgentEvent(event, {
          agentRole: this.agentRole,
          agentLabel: this.agentLabel,
          lane: this.lane,
          emitSeq: ++this.bgEmitSeq,
        })
        const filtered = filterOutboundTurnEvent(mapped, this.cliStreamProfile, this.turnBudget, {
          secrets: this.secrets,
        })
        if (filtered) {
          await this.client.postEvent(this.projectId, filtered).catch(() => {})
        }
      }
      if (typeof this.client.updateStudioStatus === 'function') {
        const mappedStatus = mapBackgroundTasksToStudioStatus(event)
        const filteredStatus = filterStudioStatusUpdate(
          mappedStatus,
          this.cliStreamProfile,
          this.turnBudget,
          { secrets: this.secrets },
        )
        if (filteredStatus) {
          await this.client.updateStudioStatus(this.projectId, filteredStatus).catch(() => {})
        }
      }
    }
  }

  private async emitCliThought(event: CliThoughtEvent): Promise<void> {
    if (this.cliStreamProfile.tier === 'L0') {
      this.turnBudget.recordSaved(utf8JsonBytes(event))
      return
    }

    if (typeof this.client.postTeamEvent === 'function') {
      if (!this.turnBudget.tryConsume(event)) return
      try {
        await this.client.postTeamEvent(this.projectId, event)
        this.emittedStepsCount += 1
      } catch (err) {
        this.onLog?.('WARN', 'cli_thought_post_team_event_failed', {
          projectId: this.projectId,
          error: err instanceof Error ? err.message.slice(0, 120) : String(err),
        })
      }
    }

    if (this.emitProtocolEvents && typeof this.client.postEvent === 'function') {
      const mapped = mapCliThoughtToAgentEvent(event, {
        projectId: this.projectId,
        agentRole: this.agentRole,
        agentLabel: this.agentLabel,
        lane: this.lane,
        emitTick: ++this.thoughtEmitTick,
      })
      const filtered = filterOutboundTurnEvent(mapped, this.cliStreamProfile, this.turnBudget, {
        secrets: this.secrets,
      })
      if (filtered) {
        await this.client.postEvent(this.projectId, filtered).catch(() => {})
        this.emittedStepsCount += 1
      }
    }
  }

  private async emitCliAction(event: CliActionEvent): Promise<void> {
    if (this.cliStreamProfile.tier === 'L0') {
      this.turnBudget.recordSaved(utf8JsonBytes(event))
      return
    }

    if (typeof this.client.postTeamEvent === 'function') {
      if (!this.turnBudget.tryConsume(event)) return
      try {
        await this.client.postTeamEvent(this.projectId, event)
        this.emittedStepsCount += 1
      } catch (err) {
        this.onLog?.('WARN', 'cli_action_post_team_event_failed', {
          projectId: this.projectId,
          error: err instanceof Error ? err.message.slice(0, 120) : String(err),
        })
      }
    }

    if (this.emitProtocolEvents && typeof this.client.postEvent === 'function') {
      const mapped = mapCliActionToAgentEvent(event, {
        projectId: this.projectId,
        agentRole: this.agentRole,
        agentLabel: this.agentLabel,
        lane: this.lane,
      })
      const filtered = filterOutboundTurnEvent(mapped, this.cliStreamProfile, this.turnBudget, {
        secrets: this.secrets,
      })
      if (filtered) {
        await this.client.postEvent(this.projectId, filtered).catch(() => {})
        this.emittedStepsCount += 1
      }
    }
  }

  private async emitStep(step: ToolActivityStep, emitToProtocol: boolean): Promise<void> {
    if (this.cliStreamProfile.tier === 'L0') {
      this.turnBudget.recordSaved(utf8JsonBytes(step))
      return
    }

    const event: SwarmBoardRelayEvent = {
      kind: 'tool_activity',
      projectId: this.projectId,
      turnId: this.turnId,
      collaborationMode: this.collaborationMode,
      step,
      stepsCount: this.getActiveStepsCount(),
      lastActivityAt: step.lastActivityAt,
      staleWarning: Boolean(step.staleWarning),
      elapsedMs: step.elapsedMs ?? 0,
    }

    if (typeof this.client.postTeamEvent === 'function') {
      if (!this.turnBudget.tryConsume(event)) return
      try {
        await this.client.postTeamEvent(this.projectId, event)
        this.emittedStepsCount += 1
      } catch (err) {
        this.onLog?.('WARN', 'tool_activity_post_team_event_failed', {
          projectId: this.projectId,
          error: err instanceof Error ? err.message.slice(0, 120) : String(err),
        })
      }
    }

    if (emitToProtocol && this.emitProtocolEvents && typeof this.client.postEvent === 'function') {
      const durationSuffix =
        step.status === 'done' && typeof step.durationMs === 'number'
          ? ` ✓ 完成 · ${(step.durationMs / 1000).toFixed(1)}s`
          : ''
      const cleanSummary = `${step.label}${durationSuffix}`.slice(0, 300)
      const mapped: PostAgentEventInput = {
        idempotencyKey: `ta:${this.projectId}:${step.stepKey}:${step.status}`,
        actor: {
          name: this.agentLabel,
          agentRole: this.agentRole,
          agentLabel: this.agentLabel,
          dispatchId: step.stepKey,
        },
        payload: {
          kind: 'team_activity',
          agentRole: this.agentRole,
          agentLabel: this.agentLabel,
          status:
            step.status === 'done'
              ? 'done'
              : step.status === 'warn'
                ? 'reviewing'
                : 'working',
          dispatchId: step.stepKey,
          taskType: 'tool_activity',
          targetSection: step.staleWarning ? 'stale_warning' : `turn_${this.turnId}`,
          summary: cleanSummary,
          ...(step.status === 'done' ? { progress: 100 } : {}),
          lane: this.lane,
        },
      }
      const filtered = filterOutboundTurnEvent(mapped, this.cliStreamProfile, this.turnBudget, {
        secrets: this.secrets,
      })
      if (filtered) {
        await this.client.postEvent(this.projectId, filtered).catch(() => {})
        this.emittedStepsCount += 1
      }
    }
  }
}
