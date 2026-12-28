// Tool step & CLI action lifecycle coordinator for LiveTurnActivityRelay.
// Handles wakeup tracking, tool_start / tool_done transitions, transcript result settlement,
// output enrichment, and completion of open steps.
import type { CliStreamProfile, SpecialistRoleProfile } from '@agentrouter-top/container-protocol'
import { translateToolCallToCliAction } from '../cli-stream-telemetry.ts'
import {
  type BackgroundTasksTracker,
  type ProcessLifecycleReducer,
  normalizeCliToolName,
  resolveProcessEventKind,
  unwrapMcpToolCall,
} from '../live-process-telemetry.ts'
import type { StreamJsonStepActivity } from '../runner-command.ts'
import { isSuppressedTraceTool, type TurnTraceCompactor } from '../turn-trace-compactor.ts'
import type {
  CliActionEvent,
  CliActionStatus,
  ProcessLifecycleEvent,
} from '../types.ts'
import {
  type TurnTraceFlushController,
  buildCliActionAndProcess,
  buildToolActivityStepPayload,
  buildTurnTraceEntryForAction,
  enrichTrackedActionFromOutput,
  getActionDetailMaxChars,
  isCustomerReplyTool,
} from './live-action-trace.ts'
import { translateToolCallToCustomerLabel } from './teamwork-milestones.ts'
import {
  MAX_FOLDED_TOOL_STEPS_PER_TURN,
  MAX_TOOL_STEPS_PER_TURN,
  type ToolActivityStep,
  type TrackedCliAction,
  type TrackedToolStep,
} from './types.ts'

export interface LiveToolLifecycleHost {
  projectId: string
  turnId: string
  turnKey: string
  turnStartedAtMs: number
  defaultModel: string | null
  cliStreamProfile: CliStreamProfile
  traceEmitMode: 'folded' | 'legacy'
  emitWakeupAsProjectEvent: boolean
  hasTeamEventSink: boolean
  secrets: readonly string[]
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  knownFileNames: Map<string, string>
  processReducer: ProcessLifecycleReducer
  traceCompactor: TurnTraceCompactor
  bgTracker: BackgroundTasksTracker
  traceController: TurnTraceFlushController
  getLastActivityAtMs: () => number
  setInFlightTurn: (inFlight: boolean) => void
  markReplyPosted: () => void
  isReplyPosted: () => boolean
  finalizeActiveThought: (ts: number) => void
  trackChildConversation: (convId: string) => void
  flushBackgroundTasksIfChanged: (nowIso: string) => void
  enqueueWakeup: (step: ToolActivityStep) => void
  enqueueStep: (step: ToolActivityStep, emitToProtocol: boolean) => void
  enqueueAction: (event: CliActionEvent) => void
  enqueueProcess: (event: ProcessLifecycleEvent, emitToProtocol: boolean) => void
}

export class LiveToolLifecycleCoordinator {
  private readonly host: LiveToolLifecycleHost
  private readonly activeSteps = new Map<string, TrackedToolStep>()
  private readonly activeActions = new Map<string, TrackedCliAction>()
  private stepSeq = 0

  constructor(host: LiveToolLifecycleHost) {
    this.host = host
  }

  getActiveStepsCount(): number {
    return this.activeSteps.size
  }

  hasAction(actionKey: string): boolean {
    return this.activeActions.has(actionKey)
  }

  registerWakeup(wakeupKey: string, label: string, nowMs: number, skipWakeupEmit: boolean): void {
    const tracked: TrackedToolStep = {
      stepKey: wakeupKey,
      label,
      startedAtMs: nowMs,
      done: false,
    }
    this.activeSteps.set(wakeupKey, tracked)
    if (!skipWakeupEmit) {
      const wakeupPayload = this.buildStepPayload(tracked, 'running', nowMs, false)
      this.host.enqueueWakeup(wakeupPayload)
    }
  }

  completeWakeupIfPending(
    wakeupKey: string,
    activityKind: StreamJsonStepActivity['kind'],
    ts: number,
  ): void {
    const wakeup = this.activeSteps.get(wakeupKey)
    if (wakeup && !wakeup.done && activityKind !== 'init') {
      wakeup.done = true
      if (
        this.host.traceEmitMode !== 'folded' &&
        (this.host.emitWakeupAsProjectEvent || this.host.hasTeamEventSink)
      ) {
        this.host.enqueueStep(this.buildStepPayload(wakeup, 'done', ts, false), false)
      }
    }
  }

  handleToolStart(
    activity: StreamJsonStepActivity,
    wakeupKey: string,
    ts: number,
    nowIso: string,
  ): void {
    const unwrapped = unwrapMcpToolCall(activity.toolName, activity.args)
    const effectiveToolName = unwrapped.toolName
    const effectiveArgs = unwrapped.args
    const normalizedTool = normalizeCliToolName(effectiveToolName)
    const isReplyTool = isCustomerReplyTool(normalizedTool)
    this.host.setInFlightTurn(!isReplyTool)
    this.host.finalizeActiveThought(ts)
    const silent = isSuppressedTraceTool(effectiveToolName, effectiveArgs)
    const label = translateToolCallToCustomerLabel(effectiveToolName, effectiveArgs)
    const dedupeKey = this.buildActionKey(activity.toolCallId)
    if (this.activeSteps.has(dedupeKey) || this.activeActions.has(dedupeKey)) {
      // Support in-place transition running <-> waiting on the exact same toolCallId!
      const existingAction = this.activeActions.get(dedupeKey)
      if (
        existingAction &&
        !existingAction.done &&
        activity.waiting &&
        existingAction.status !== 'waiting'
      ) {
        existingAction.status = 'waiting'
        this.emitActionAndProcess(existingAction, 'waiting', ts)
      }
      if (
        isReplyTool &&
        this.host.traceEmitMode === 'folded' &&
        this.host.traceController.hasPendingRunningState()
      ) {
        this.host.traceController.flush(false)
      }
      return
    }
    const maxToolSteps =
      this.host.traceEmitMode === 'folded'
        ? MAX_FOLDED_TOOL_STEPS_PER_TURN
        : MAX_TOOL_STEPS_PER_TURN
    if (this.activeSteps.size >= maxToolSteps) {
      if (isReplyTool) {
        this.completeOpenSteps(wakeupKey, ts)
        if (
          this.host.traceEmitMode === 'folded' &&
          this.host.traceController.hasPendingRunningState()
        ) {
          this.host.traceController.flush(false)
        }
      }
      return
    }

    // Close prior running non-wakeup steps from earlier stepIndex (keep parallel same-step actions open!)
    for (const prev of this.activeSteps.values()) {
      if (!prev.done && prev.stepKey !== wakeupKey) {
        const prevAction = this.activeActions.get(prev.stepKey)
        const sameParallelStep =
          prevAction !== undefined &&
          prevAction.stepIndex !== undefined &&
          activity.stepIndex !== undefined &&
          prevAction.stepIndex === activity.stepIndex
        if (!sameParallelStep) {
          prev.done = true
          if (!prevAction?.silent && this.host.traceEmitMode !== 'folded') {
            this.host.enqueueStep(this.buildStepPayload(prev, 'done', ts, false), false)
          }
          if (prevAction && !prevAction.done) {
            prevAction.done = true
            prevAction.status = 'done'
            this.emitActionAndProcess(prevAction, 'done', ts)
          }
        }
      }
    }

    const trackedStep: TrackedToolStep = {
      stepKey: dedupeKey,
      label,
      startedAtMs: ts,
      done: false,
    }
    this.activeSteps.set(dedupeKey, trackedStep)
    if (!silent && this.host.traceEmitMode !== 'folded') {
      this.host.enqueueStep(this.buildStepPayload(trackedStep, 'running', ts, false), false)
    }

    const initialStatus: CliActionStatus = activity.waiting ? 'waiting' : 'running'
    const trackedAction = this.createTrackedAction(
      dedupeKey,
      effectiveToolName,
      effectiveArgs,
      silent,
      activity.stepIndex,
      ts,
      initialStatus,
      false,
    )
    this.activeActions.set(dedupeKey, trackedAction)
    this.emitActionAndProcess(trackedAction, initialStatus, ts)

    if (
      isReplyTool &&
      this.host.traceEmitMode === 'folded' &&
      this.host.traceController.hasPendingRunningState()
    ) {
      this.host.traceController.flush(false)
    }

    // Track multi-primitive background tasks (`teamwork` / `agent` / `cron`)
    const bgItem = this.host.bgTracker.recordToolStart({
      taskId: dedupeKey,
      toolName: effectiveToolName,
      args: effectiveArgs,
      defaultModel: activity.model ?? this.host.defaultModel,
      nowIso,
      secrets: this.host.secrets,
      specialists: this.host.specialists,
    })
    if (bgItem) {
      this.host.flushBackgroundTasksIfChanged(nowIso)
    }
  }

  handleToolDone(
    activity: StreamJsonStepActivity,
    wakeupKey: string,
    ts: number,
    nowIso: string,
  ): void {
    const unwrapped = unwrapMcpToolCall(activity.toolName, activity.args)
    const targetKey = activity.toolCallId
      ? `tc_${this.host.turnId}_${activity.toolCallId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)}`
      : null
    const matchStep = targetKey
      ? this.activeSteps.get(targetKey)
      : [...this.activeSteps.values()].reverse().find((s) => !s.done && s.stepKey !== wakeupKey)
    const matchAction = targetKey
      ? this.activeActions.get(targetKey)
      : [...this.activeActions.values()]
          .reverse()
          .find((a) => !a.done && a.toolName === unwrapped.toolName) ??
        [...this.activeActions.values()].reverse().find((a) => !a.done)

    const effectiveToolName =
      normalizeCliToolName(unwrapped.toolName) === 'call_mcp_tool' && matchAction
        ? matchAction.toolName
        : unwrapped.toolName
    const effectiveArgs = unwrapped.args ?? matchAction?.args
    const normalizedTool = normalizeCliToolName(effectiveToolName)
    const isReplyTool = isCustomerReplyTool(normalizedTool)
    const isReplyPosted = isReplyTool && !activity.failed
    if (isReplyPosted) {
      this.host.markReplyPosted()
      this.host.setInFlightTurn(false)
    } else {
      this.host.setInFlightTurn(true)
    }

    this.host.finalizeActiveThought(ts)
    const silent =
      Boolean(matchAction?.silent) || isSuppressedTraceTool(effectiveToolName, effectiveArgs)
    if (matchStep && !matchStep.done) {
      matchStep.done = true
      if (!silent && this.host.traceEmitMode !== 'folded') {
        this.host.enqueueStep(this.buildStepPayload(matchStep, 'done', ts, false), false)
      }
    }

    const finalStatus: CliActionStatus = activity.failed ? 'failed' : 'done'
    const maxToolSteps =
      this.host.traceEmitMode === 'folded'
        ? MAX_FOLDED_TOOL_STEPS_PER_TURN
        : MAX_TOOL_STEPS_PER_TURN
    if (matchAction && !matchAction.done) {
      matchAction.done = true
      matchAction.status = finalStatus
      this.enrichActionFromOutput(matchAction, activity.toolOutput, ts)
      this.emitActionAndProcess(matchAction, finalStatus, ts)
    } else if (!matchAction && this.activeActions.size < maxToolSteps) {
      const key = targetKey ?? this.buildActionKey()
      const startedAtMs = Math.max(this.host.turnStartedAtMs, ts - 400)
      const label = translateToolCallToCustomerLabel(effectiveToolName, effectiveArgs)
      const trackedStep: TrackedToolStep = {
        stepKey: key,
        label,
        startedAtMs,
        done: true,
      }
      this.activeSteps.set(key, trackedStep)
      if (!silent && this.host.traceEmitMode !== 'folded') {
        this.host.enqueueStep(this.buildStepPayload(trackedStep, 'done', ts, false), false)
      }

      const trackedAction = this.createTrackedAction(
        key,
        effectiveToolName,
        effectiveArgs,
        silent,
        activity.stepIndex,
        startedAtMs,
        finalStatus,
        true,
      )
      this.activeActions.set(key, trackedAction)
      this.host.bgTracker.recordToolStart({
        taskId: key,
        toolName: effectiveToolName,
        args: effectiveArgs,
        defaultModel: activity.model ?? this.host.defaultModel,
        nowIso,
        secrets: this.host.secrets,
        specialists: this.host.specialists,
      })
      this.enrichActionFromOutput(trackedAction, activity.toolOutput, ts)
      this.emitActionAndProcess(trackedAction, finalStatus, ts)
      this.host.flushBackgroundTasksIfChanged(nowIso)
    }

    if (
      isReplyPosted &&
      this.host.traceEmitMode === 'folded' &&
      this.host.traceController.hadGapOrRunning()
    ) {
      this.host.traceController.flush(false)
    }

    // If a non-async background task tool failed immediately, reflect done state cleanly
    if (activity.failed && targetKey) {
      this.host.bgTracker.markTaskState(targetKey, 'done', nowIso, '已完成')
      this.host.flushBackgroundTasksIfChanged(nowIso)
    }
  }

  settleTranscriptAction(
    actionKey: string,
    rawOut: string,
    isFailed: boolean,
    nowMs: number,
  ): void {
    const trackedAction = this.activeActions.get(actionKey)
    const trackedStep = this.activeSteps.get(actionKey)
    if (trackedAction) {
      const enriched = this.enrichActionFromOutput(trackedAction, rawOut, nowMs)
      const nextStatus: CliActionStatus = isFailed ? 'failed' : 'done'
      if (isCustomerReplyTool(normalizeCliToolName(trackedAction.toolName)) && !isFailed) {
        this.host.markReplyPosted()
        this.host.setInFlightTurn(false)
        this.host.finalizeActiveThought(nowMs)
      }
      if (!trackedAction.done || enriched || trackedAction.status !== nextStatus) {
        trackedAction.done = true
        trackedAction.status = nextStatus
        this.emitActionAndProcess(trackedAction, nextStatus, nowMs)
      }
      if (
        this.host.isReplyPosted() &&
        this.host.traceEmitMode === 'folded' &&
        this.host.traceController.hadGapOrRunning()
      ) {
        this.host.traceController.flush(false)
      }
    }
    if (trackedStep && !trackedStep.done) {
      trackedStep.done = true
      if (!trackedAction?.silent && this.host.traceEmitMode !== 'folded') {
        this.host.enqueueStep(this.buildStepPayload(trackedStep, 'done', nowMs, false), false)
      }
    }
  }

  completeOpenSteps(wakeupKey: string, ts: number): void {
    for (const step of this.activeSteps.values()) {
      if (!step.done) {
        step.done = true
        const linkedAction = this.activeActions.get(step.stepKey)
        if (linkedAction?.silent) continue
        if (
          step.stepKey === wakeupKey &&
          !this.host.emitWakeupAsProjectEvent &&
          !this.host.hasTeamEventSink
        ) {
          continue
        }
        if (this.host.traceEmitMode !== 'folded') {
          this.host.enqueueStep(this.buildStepPayload(step, 'done', ts, false), false)
        }
      }
    }
    for (const action of this.activeActions.values()) {
      if (!action.done) {
        action.done = true
        action.status = 'done'
        this.emitActionAndProcess(action, 'done', ts)
      }
    }
  }

  private buildActionKey(toolCallId?: string): string {
    return toolCallId
      ? `tc_${this.host.turnId}_${toolCallId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)}`
      : `step_${this.host.turnId}_${++this.stepSeq}`
  }

  private buildStepPayload(
    tracked: TrackedToolStep,
    status: 'running' | 'done' | 'warn',
    ts: number,
    staleWarning: boolean,
  ): ToolActivityStep {
    return buildToolActivityStepPayload(
      tracked,
      status,
      ts,
      staleWarning,
      this.host.getLastActivityAtMs(),
      this.host.turnStartedAtMs,
    )
  }

  private createTrackedAction(
    actionId: string,
    toolName: string,
    args: Record<string, unknown> | undefined,
    silent: boolean,
    stepIndex: number | undefined,
    startedAtMs: number,
    status: CliActionStatus,
    done: boolean,
  ): TrackedCliAction {
    const translated = translateToolCallToCliAction(toolName, args, {
      knownFileNames: this.host.knownFileNames,
      secrets: this.host.secrets,
      specialists: this.host.specialists,
      maxDetailChars: getActionDetailMaxChars(this.host.cliStreamProfile),
    })
    const processKind = resolveProcessEventKind(toolName, args)
    return {
      actionId,
      toolName,
      category: translated.category,
      processKind,
      args,
      silent,
      verb: translated.verb,
      target: translated.target,
      detail: translated.detail,
      stepIndex,
      startedAtMs,
      status,
      done,
    }
  }

  private enrichActionFromOutput(
    tracked: TrackedCliAction,
    rawOutput: string | undefined,
    ts: number,
  ): boolean {
    return enrichTrackedActionFromOutput(tracked, rawOutput, ts, {
      knownFileNames: this.host.knownFileNames,
      bgTracker: this.host.bgTracker,
      defaultModel: this.host.defaultModel,
      specialists: this.host.specialists,
      onTrackChildConversation: (convId) => this.host.trackChildConversation(convId),
      onBackgroundTasksChanged: (nowIso) => this.host.flushBackgroundTasksIfChanged(nowIso),
    })
  }

  private emitActionAndProcess(tracked: TrackedCliAction, status: CliActionStatus, ts: number): void {
    if (tracked.silent) return
    const { actionEvent, processEvent } = buildCliActionAndProcess(tracked, status, ts, {
      projectId: this.host.projectId,
      turnKey: this.host.turnKey,
      processReducer: this.host.processReducer,
      knownFileNames: this.host.knownFileNames,
      secrets: this.host.secrets,
      specialists: this.host.specialists,
    })
    const traceEntry = buildTurnTraceEntryForAction(tracked, actionEvent, processEvent, status, ts)
    this.host.traceCompactor.upsert(traceEntry)

    if (this.host.traceEmitMode === 'folded') {
      const immediate =
        status === 'failed' ||
        status === 'waiting' ||
        traceEntry.kind === 'canvas_focus' ||
        traceEntry.kind === 'feedback'
      this.host.traceController.scheduleFlush(immediate)
      return
    }

    this.host.enqueueAction(actionEvent)
    if (processEvent) {
      this.host.enqueueProcess(processEvent, false)
    }
  }
}
