// Live Antigravity-CLI-grade turn telemetry relay (`teamwork` & `swarm`).
// Orchestrates live thought tracking, tool/action lifecycle, folded turn traces,
// background tasks, transcript polling, liveness warnings, and serialized dispatch.
import { TurnEdgeBudget, resolveCliStreamProfile } from '../../edge-filter.ts'
import { extractSafeCustomerBasename } from '../cli-stream-telemetry.ts'
import {
  BackgroundTasksTracker,
  ProcessLifecycleReducer,
  formatHonestModelDisplayName,
  sanitizeHonestTaskName,
} from '../live-process-telemetry.ts'
import type { StreamJsonStepActivity } from '../runner-command.ts'
import { TurnTraceCompactor, type TurnTraceDisplayRow } from '../turn-trace-compactor.ts'
import type {
  BackgroundTaskItem,
  CollaborationMode,
  ProcessLifecycleEvent,
  SwarmBoardLivePayload,
} from '../types.ts'
import { TurnTraceFlushController } from './live-action-trace.ts'
import { LiveThoughtTracker } from './live-thought-tracker.ts'
import { LiveToolLifecycleCoordinator } from './live-tool-lifecycle.ts'
import { LiveTranscriptPoller } from './transcript-poller.ts'
import { LiveTurnEventDispatcher } from './turn-event-emitters.ts'
import {
  DEFAULT_LIVENESS_INTERVAL_MS,
  DEFAULT_STALE_WARN_THRESHOLD_MS,
  DEFAULT_THOUGHT_THROTTLE_MS,
  DEFAULT_TRACE_THROTTLE_MS,
  DEFAULT_TRANSCRIPT_POLL_INTERVAL_MS,
  type LiveTurnActivityRelayOptions,
  type ToolActivityStep,
} from './types.ts'

/**
 * Streams live Antigravity-CLI-grade telemetry during EVERY turn (`teamwork` & `swarm`):
 * - `cli_thought`: periodic (~2.5s cadence) sanitized live excerpt deltas with stable `eventId` (`running` -> `done`)
 * - `process_event` & `cli_action`: unified 7x4 in-place lifecycle events (`thought|read|spawn|message_subagent|wait_subagent|canvas_focus|feedback|cron`)
 * - `background_tasks`: honest multi-primitive (`swarm|teamwork|agent|cron`) live short-action telemetry
 * - `tool_activity`: backward-compatible live pulses & >20s amber stall warnings
 * Combines stdout `stream-json` callbacks with incremental `transcript.jsonl` (+ active child subagent transcripts)
 * tailing, enforcing strict security sanitization and `cliStreamProfile` budgets (`L0` suppressed, `L2` default).
 */
export class LiveTurnActivityRelay {
  readonly projectId: string
  readonly turnId: string
  readonly turnKey: string
  readonly collaborationMode: CollaborationMode

  private readonly defaultModel: string | null
  private readonly knownFileNames: Map<string, string>
  private readonly livenessCheckIntervalMs: number
  private readonly staleWarnThresholdMs: number
  private readonly transcriptPollIntervalMs: number
  private readonly thoughtCadenceMs: number
  private readonly traceEmitMode: 'folded' | 'legacy'
  private readonly skipWakeupEmit: boolean
  private readonly now: () => number

  private readonly turnStartedAtMs: number
  private lastActivityAtMs: number
  private staleWarnedForCurrentSilence = false
  private stopped = false
  private inFlightTurn = false
  private replyPosted = false

  private readonly processReducer = new ProcessLifecycleReducer()
  private readonly traceCompactor: TurnTraceCompactor
  private readonly bgTracker = new BackgroundTasksTracker()
  private readonly dispatcher: LiveTurnEventDispatcher
  private readonly traceController: TurnTraceFlushController
  private readonly thoughtTracker: LiveThoughtTracker
  private readonly transcriptPoller: LiveTranscriptPoller
  private readonly toolLifecycle: LiveToolLifecycleCoordinator

  private livenessTimer: ReturnType<typeof setInterval> | null = null
  private transcriptTimer: ReturnType<typeof setInterval> | null = null
  private thoughtPulseTimer: ReturnType<typeof setInterval> | null = null

  constructor(options: LiveTurnActivityRelayOptions) {
    this.projectId = options.projectId
    this.turnId = options.turnId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'turn'
    this.turnKey =
      (options.turnKey ?? options.turnId).replace(/[^a-zA-Z0-9_:-]/g, '').slice(0, 80) || this.turnId
    const agentRole = (options.agentRole ?? 'coordinator').slice(0, 64)
    const agentLabel = sanitizeHonestTaskName(options.agentLabel, agentRole, {
      secrets: options.secrets,
      specialists: options.specialists,
      maxChars: 120,
    })
    this.defaultModel = formatHonestModelDisplayName(options.model)
    const lane = options.lane ?? 'frontdesk'
    this.collaborationMode = options.collaborationMode ?? 'teamwork'
    const cliStreamProfile = options.cliStreamProfile ?? resolveCliStreamProfile({ tier: 'L2' })
    const turnBudget =
      options.turnBudget ?? new TurnEdgeBudget(cliStreamProfile.maxPayloadBytesPerTurn)
    const secrets = options.secrets ?? []
    this.knownFileNames = new Map<string, string>()
    if (options.knownFileNames) {
      for (const [id, name] of options.knownFileNames.entries()) {
        const safe = extractSafeCustomerBasename(name)
        if (id && safe) this.knownFileNames.set(id, safe)
      }
    }
    this.livenessCheckIntervalMs = Math.max(
      250,
      options.livenessCheckIntervalMs ?? DEFAULT_LIVENESS_INTERVAL_MS,
    )
    this.staleWarnThresholdMs = Math.max(
      1_000,
      options.staleWarnThresholdMs ?? DEFAULT_STALE_WARN_THRESHOLD_MS,
    )
    this.transcriptPollIntervalMs = Math.max(
      250,
      options.transcriptPollIntervalMs ?? DEFAULT_TRANSCRIPT_POLL_INTERVAL_MS,
    )
    const explicitThrottle = options.thoughtThrottleMs ?? options.thoughtCadenceMs
    const thoughtThrottleMs = Math.max(0, explicitThrottle ?? DEFAULT_THOUGHT_THROTTLE_MS)
    this.thoughtCadenceMs = Math.max(
      250,
      options.thoughtCadenceMs ??
        (thoughtThrottleMs > 0 ? thoughtThrottleMs : DEFAULT_THOUGHT_THROTTLE_MS),
    )
    this.traceEmitMode = options.traceEmitMode ?? 'legacy'
    const traceThrottleMs = Math.max(0, options.traceThrottleMs ?? DEFAULT_TRACE_THROTTLE_MS)
    this.traceCompactor = new TurnTraceCompactor(this.turnKey)
    const emitProtocolEvents =
      options.emitProtocolEvents ??
      (typeof options.client.postEvent === 'function' &&
        typeof options.client.postTeamEvent !== 'function')
    const emitWakeupAsProjectEvent = options.emitWakeupAsProjectEvent ?? false
    this.skipWakeupEmit = options.skipWakeupEmit ?? false
    this.now = options.now ?? (() => Date.now())
    this.turnStartedAtMs = this.now()
    this.lastActivityAtMs = this.turnStartedAtMs

    this.dispatcher = new LiveTurnEventDispatcher({
      projectId: this.projectId,
      turnId: this.turnId,
      client: options.client,
      agentRole,
      agentLabel,
      lane,
      collaborationMode: this.collaborationMode,
      cliStreamProfile,
      turnBudget,
      secrets,
      emitProtocolEvents,
      emitWakeupAsProjectEvent,
      getActiveStepsCount: () => this.toolLifecycle.getActiveStepsCount(),
      onLog: options.onLog,
    })

    this.traceController = new TurnTraceFlushController({
      turnId: this.turnId,
      traceEmitMode: this.traceEmitMode,
      traceThrottleMs,
      traceCompactor: this.traceCompactor,
      now: this.now,
      getLifecycleState: () => ({
        inFlightTurn: this.inFlightTurn,
        replyPosted: this.replyPosted,
        stopped: this.stopped,
        lastActivityAtMs: this.lastActivityAtMs,
      }),
      onEnqueueTurnTrace: (payload, final) => this.dispatcher.enqueueTurnTrace(payload, final),
    })

    this.thoughtTracker = new LiveThoughtTracker({
      projectId: this.projectId,
      turnId: this.turnId,
      turnKey: this.turnKey,
      cliStreamProfile,
      traceEmitMode: this.traceEmitMode,
      thoughtThrottleMs,
      thoughtCadenceMs: this.thoughtCadenceMs,
      secrets,
      specialists: options.specialists,
      processReducer: this.processReducer,
      traceCompactor: this.traceCompactor,
      now: this.now,
      onEmitLegacyThought: (thoughtEvent, procEvent) => {
        this.dispatcher.enqueueThought(thoughtEvent)
        this.dispatcher.enqueueProcess(procEvent, false)
      },
      onScheduleTraceFlush: (immediate) => this.traceController.scheduleFlush(immediate),
    })

    this.transcriptPoller = new LiveTranscriptPoller({
      conversationId: options.conversationId,
      resumeTranscriptFromEnd: options.resumeTranscriptFromEnd,
      appDataDir: options.appDataDir,
      env: options.env,
    })

    this.toolLifecycle = new LiveToolLifecycleCoordinator({
      projectId: this.projectId,
      turnId: this.turnId,
      turnKey: this.turnKey,
      turnStartedAtMs: this.turnStartedAtMs,
      defaultModel: this.defaultModel,
      cliStreamProfile,
      traceEmitMode: this.traceEmitMode,
      emitWakeupAsProjectEvent,
      hasTeamEventSink: typeof options.client.postTeamEvent === 'function',
      secrets,
      specialists: options.specialists,
      knownFileNames: this.knownFileNames,
      processReducer: this.processReducer,
      traceCompactor: this.traceCompactor,
      bgTracker: this.bgTracker,
      traceController: this.traceController,
      getLastActivityAtMs: () => this.lastActivityAtMs,
      setInFlightTurn: (inFlight) => {
        this.inFlightTurn = inFlight
      },
      markReplyPosted: () => {
        this.replyPosted = true
      },
      isReplyPosted: () => this.replyPosted,
      finalizeActiveThought: (ts) => this.thoughtTracker.finalize(ts),
      trackChildConversation: (convId) => this.transcriptPoller.trackChildConversation(convId),
      flushBackgroundTasksIfChanged: (nowIso) => this.flushBackgroundTasksIfChanged(nowIso),
      enqueueWakeup: (step) => this.dispatcher.enqueueWakeup(step),
      enqueueStep: (step, emitToProtocol) => this.dispatcher.enqueueStep(step, emitToProtocol),
      enqueueAction: (event) => this.dispatcher.enqueueAction(event),
      enqueueProcess: (event, emitToProtocol) =>
        this.dispatcher.enqueueProcess(event, emitToProtocol),
    })
  }

  getLastActivityAt(): string {
    return new Date(this.lastActivityAtMs).toISOString()
  }

  getEmittedStepsCount(): number {
    return this.dispatcher.getEmittedStepsCount()
  }

  getProcessEvents(): ProcessLifecycleEvent[] {
    return this.processReducer.list()
  }

  getFoldedTraceRows(): TurnTraceDisplayRow[] {
    if (this.traceEmitMode === 'folded') {
      return this.traceController.buildPayload(false).rows
    }
    return this.traceCompactor.getRows()
  }

  getBackgroundTasks(): BackgroundTaskItem[] {
    return this.bgTracker.list()
  }

  setConversationId(convId: string | null | undefined): void {
    this.transcriptPoller.setConversationId(convId)
  }

  recordSwarmLivePayload(payload: SwarmBoardLivePayload, startedAt?: string): void {
    if (this.stopped) return
    const nowIso = new Date(this.now()).toISOString()
    this.bgTracker.recordSwarmLivePayload(payload, {
      startedAt,
      updatedAt: nowIso,
      coordinatorModel: this.defaultModel,
    })
    this.flushBackgroundTasksIfChanged(nowIso)
  }

  start(): void {
    if (this.stopped) return
    const wakeupKey = `step_${this.turnId}_wakeup`
    const nowMs = this.now()
    const wakeupLabel =
      this.collaborationMode === 'swarm' ? '正在唤醒专家团协同中枢…' : '正在唤醒工作引擎…'
    this.toolLifecycle.registerWakeup(wakeupKey, wakeupLabel, nowMs, this.skipWakeupEmit)

    if (!this.livenessTimer) {
      this.livenessTimer = setInterval(() => {
        if (this.stopped) return
        void this.checkLiveness()
      }, this.livenessCheckIntervalMs)
      this.livenessTimer.unref?.()
    }

    if (!this.transcriptTimer) {
      this.transcriptTimer = setInterval(() => {
        if (this.stopped || !this.transcriptPoller.hasConversationId()) return
        void this.pollTranscriptToolCalls().catch(() => {})
      }, this.transcriptPollIntervalMs)
      this.transcriptTimer.unref?.()
    }

    if (!this.thoughtPulseTimer) {
      this.thoughtPulseTimer = setInterval(() => {
        if (this.stopped) return
        this.pulseActiveThought()
      }, this.thoughtCadenceMs)
      this.thoughtPulseTimer.unref?.()
    }
  }

  /**
   * Periodic (~2.5s cadence) active thought heartbeat: emits sanitized live excerpt deltas
   * with stable `eventId` and `status: 'running'` while a long thinking phase is in flight.
   * Safe to invoke both from the internal cadence timer and synchronously in fake-clock tests.
   */
  pulseActiveThought(): boolean {
    if (this.stopped) return false
    return this.thoughtTracker.pulse()
  }

  recordStreamActivity(activity: StreamJsonStepActivity): void {
    if (this.stopped) return
    const ts = this.now()
    const nowIso = new Date(ts).toISOString()
    this.touchActivity(ts)

    // Complete wakeup step as soon as first real runner activity arrives
    const wakeupKey = `step_${this.turnId}_wakeup`
    this.toolLifecycle.completeWakeupIfPending(wakeupKey, activity.kind, ts)

    if (activity.kind === 'thinking') {
      this.inFlightTurn = true
      this.thoughtTracker.handleThinkingActivity(activity, ts)
      return
    }

    if (activity.kind === 'text_delta') {
      this.inFlightTurn = false
      this.thoughtTracker.finalize(ts)
      if (this.traceEmitMode === 'folded' && this.traceController.hasPendingRunningState()) {
        this.traceController.flush(false)
      }
      return
    }

    if (activity.kind === 'tool_start' && activity.toolName) {
      this.toolLifecycle.handleToolStart(activity, wakeupKey, ts, nowIso)
      return
    }

    if (activity.kind === 'tool_done' && activity.toolName) {
      this.toolLifecycle.handleToolDone(activity, wakeupKey, ts, nowIso)
      return
    }

    if (activity.kind === 'result') {
      this.inFlightTurn = false
      this.thoughtTracker.finalize(ts)
      this.toolLifecycle.completeOpenSteps(wakeupKey, ts)
      if (this.traceEmitMode === 'folded' && this.traceController.hasPendingRunningState()) {
        this.traceController.flush(false)
      }
    }
  }

  async checkLiveness(): Promise<boolean> {
    if (this.stopped) return false
    const nowMs = this.now()
    const silentMs = Math.max(0, nowMs - this.lastActivityAtMs)
    if (silentMs < this.staleWarnThresholdMs || this.staleWarnedForCurrentSilence) {
      return false
    }
    this.staleWarnedForCurrentSilence = true
    const silentSec = Math.max(1, Math.round(silentMs / 1000))
    const warnStep: ToolActivityStep = {
      stepKey: `warn_${this.turnId}_${silentSec}`,
      label: `响应偏慢 · 已超过 ${silentSec}s 无新动作`,
      status: 'warn',
      startedAt: new Date(this.lastActivityAtMs).toISOString(),
      lastActivityAt: new Date(this.lastActivityAtMs).toISOString(),
      staleWarning: true,
      elapsedMs: Math.max(0, nowMs - this.turnStartedAtMs),
    }
    this.dispatcher.enqueueStep(warnStep, true)
    await this.dispatcher.waitForEmitChain()
    return true
  }

  async pollTranscriptToolCalls(): Promise<number> {
    if (this.stopped || !this.transcriptPoller.hasConversationId()) return 0
    return this.transcriptPoller.poll({
      turnId: this.turnId,
      knownFileNames: this.knownFileNames,
      bgTracker: this.bgTracker,
      now: this.now,
      getThoughtSeq: () => this.thoughtTracker.getThoughtSeq(),
      hasAction: (key) => this.toolLifecycle.hasAction(key),
      recordStreamActivity: (activity) => this.recordStreamActivity(activity),
      settleTranscriptAction: (actionKey, rawOut, isFailed, nowMs) =>
        this.toolLifecycle.settleTranscriptAction(actionKey, rawOut, isFailed, nowMs),
      onBackgroundTasksChanged: (nowIso) => this.flushBackgroundTasksIfChanged(nowIso),
    })
  }

  async finish(): Promise<void> {
    if (this.stopped) return
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer)
      this.livenessTimer = null
    }
    if (this.transcriptTimer) {
      clearInterval(this.transcriptTimer)
      this.transcriptTimer = null
    }
    if (this.thoughtPulseTimer) {
      clearInterval(this.thoughtPulseTimer)
      this.thoughtPulseTimer = null
    }
    this.traceController.clearPendingTimer()
    if (this.transcriptPoller.hasConversationId()) {
      await this.pollTranscriptToolCalls().catch(() => {})
    }
    const ts = this.now()
    const nowIso = new Date(ts).toISOString()
    this.inFlightTurn = false
    this.thoughtTracker.finalize(ts)
    this.toolLifecycle.completeOpenSteps(`step_${this.turnId}_wakeup`, ts)
    if (this.traceEmitMode === 'folded') {
      this.traceController.flush(true)
    }
    this.bgTracker.markAllNonCronDone(nowIso)
    this.flushBackgroundTasksIfChanged(nowIso)
    this.stopped = true
    await this.dispatcher.waitForEmitChain().catch(() => {})
  }

  private flushBackgroundTasksIfChanged(nowIso: string, force = false): void {
    const bgEvent = this.bgTracker.buildEventIfChanged(this.projectId, this.turnKey, nowIso, force)
    if (bgEvent) {
      this.dispatcher.enqueueBackgroundTasks(bgEvent)
    }
  }

  private touchActivity(ts: number): void {
    if (ts >= this.lastActivityAtMs) {
      this.lastActivityAtMs = ts
    }
    this.staleWarnedForCurrentSilence = false
  }
}
