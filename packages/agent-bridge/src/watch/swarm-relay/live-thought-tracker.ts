// Active thought phase lifecycle tracker for LiveTurnActivityRelay.
// Handles sanitized thinking buffers, cadence heartbeats, finalization, and trace/process upsert.
import type { CliStreamProfile, SpecialistRoleProfile } from '@agentrouter-top/container-protocol'
import { sanitizeCliThoughtText } from '../cli-stream-telemetry.ts'
import type { ProcessLifecycleReducer } from '../live-process-telemetry.ts'
import type { StreamJsonStepActivity } from '../runner-command.ts'
import {
  sanitizeSingleLineThoughtExcerpt,
  type TurnTraceCompactor,
} from '../turn-trace-compactor.ts'
import type {
  CliThoughtEvent,
  CliThoughtStatus,
  ProcessEventStatus,
  ProcessLifecycleEvent,
} from '../types.ts'
import {
  MAX_RAW_THOUGHT_BUFFER_CHARS,
  MAX_THOUGHT_PULSES_PER_PHASE,
  type ActiveCliThought,
} from './types.ts'

export interface LiveThoughtTrackerOptions {
  projectId: string
  turnId: string
  turnKey: string
  cliStreamProfile: CliStreamProfile
  traceEmitMode: 'folded' | 'legacy'
  thoughtThrottleMs: number
  thoughtCadenceMs: number
  secrets: readonly string[]
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  processReducer: ProcessLifecycleReducer
  traceCompactor: TurnTraceCompactor
  now: () => number
  onEmitLegacyThought: (thoughtEvent: CliThoughtEvent, procEvent: ProcessLifecycleEvent) => void
  onScheduleTraceFlush: (immediate: boolean) => void
}

export class LiveThoughtTracker {
  private readonly projectId: string
  private readonly turnId: string
  private readonly turnKey: string
  private readonly cliStreamProfile: CliStreamProfile
  private readonly traceEmitMode: 'folded' | 'legacy'
  private readonly thoughtThrottleMs: number
  private readonly thoughtCadenceMs: number
  private readonly secrets: readonly string[]
  private readonly specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  private readonly processReducer: ProcessLifecycleReducer
  private readonly traceCompactor: TurnTraceCompactor
  private readonly now: () => number
  private readonly onEmitLegacyThought: (
    thoughtEvent: CliThoughtEvent,
    procEvent: ProcessLifecycleEvent,
  ) => void
  private readonly onScheduleTraceFlush: (immediate: boolean) => void

  private thoughtSeq = 0
  private activeThought: ActiveCliThought | null = null

  constructor(options: LiveThoughtTrackerOptions) {
    this.projectId = options.projectId
    this.turnId = options.turnId
    this.turnKey = options.turnKey
    this.cliStreamProfile = options.cliStreamProfile
    this.traceEmitMode = options.traceEmitMode
    this.thoughtThrottleMs = options.thoughtThrottleMs
    this.thoughtCadenceMs = options.thoughtCadenceMs
    this.secrets = options.secrets
    this.specialists = options.specialists
    this.processReducer = options.processReducer
    this.traceCompactor = options.traceCompactor
    this.now = options.now
    this.onEmitLegacyThought = options.onEmitLegacyThought
    this.onScheduleTraceFlush = options.onScheduleTraceFlush
  }

  getThoughtSeq(): number {
    return this.thoughtSeq
  }

  private getSanitizeLimits(): { includeFullText: boolean; maxFullChars: number } {
    if (this.cliStreamProfile.tier === 'L1') {
      return {
        includeFullText: Boolean(this.cliStreamProfile.includeThinkingSummary),
        maxFullChars: 600,
      }
    }
    if (this.cliStreamProfile.tier === 'L3') {
      return { includeFullText: true, maxFullChars: 1_800 }
    }
    return { includeFullText: true, maxFullChars: 1_200 }
  }

  /**
   * Periodic (~2.5s cadence) active thought heartbeat: emits sanitized live excerpt deltas
   * with stable `eventId` and `status: 'running'` while a long thinking phase is in flight.
   */
  pulse(): boolean {
    const current = this.activeThought
    if (!current || current.done || !current.rawBuffer.trim()) return false
    if (current.pulseCount >= MAX_THOUGHT_PULSES_PER_PHASE) return false

    const ts = this.now()
    const elapsedSinceEmit = ts - current.lastEmitAtMs
    if (current.emittedOnce && elapsedSinceEmit < this.thoughtThrottleMs) {
      return false
    }

    const limits = this.getSanitizeLimits()
    const sanitized = sanitizeCliThoughtText(current.rawBuffer, {
      secrets: this.secrets,
      specialists: this.specialists,
      includeFullText: limits.includeFullText,
      maxFullChars: limits.maxFullChars,
    })
    if (!sanitized.summary) return false

    const liveExcerpt = sanitized.liveExcerpt || sanitized.summary
    const excerptChanged =
      liveExcerpt !== current.lastExcerpt || sanitized.summary !== current.lastSummary
    // Emit when new excerpt text arrived OR cadence elapsed on a long silent think so shimmer timer breathes
    if (
      current.emittedOnce &&
      !current.dirty &&
      !excerptChanged &&
      elapsedSinceEmit < this.thoughtCadenceMs
    ) {
      return false
    }

    current.emittedOnce = true
    current.dirty = false
    current.lastEmitAtMs = ts
    current.lastSummary = sanitized.summary
    current.lastExcerpt = liveExcerpt
    current.pulseCount += 1
    this.emitThoughtAndProcess(current, liveExcerpt, sanitized.fullText, 'running', ts)
    return true
  }

  handleThinkingActivity(activity: StreamJsonStepActivity, ts: number): void {
    const incomingFull = activity.thoughtText
    const incomingDelta = activity.thoughtDelta

    if (!incomingFull && !incomingDelta) {
      if (activity.thoughtDone && this.activeThought && !this.activeThought.done) {
        this.finalize(ts)
      }
      return
    }

    const stepChanged =
      this.activeThought !== null &&
      activity.stepIndex !== undefined &&
      this.activeThought.stepIndex !== undefined &&
      activity.stepIndex !== this.activeThought.stepIndex

    if (!this.activeThought || this.activeThought.done || stepChanged) {
      if (this.activeThought && !this.activeThought.done) {
        this.finalize(ts)
      }
      this.activeThought = {
        thoughtId: `th_${this.turnId}_${++this.thoughtSeq}`,
        stepIndex: activity.stepIndex,
        rawBuffer: '',
        startedAtMs: ts,
        lastEmitAtMs: 0,
        lastSummary: '',
        lastExcerpt: '',
        pulseCount: 0,
        dirty: false,
        emittedOnce: false,
        done: false,
      }
    }

    const current = this.activeThought
    if (incomingFull) {
      current.rawBuffer = incomingFull.slice(0, MAX_RAW_THOUGHT_BUFFER_CHARS)
      current.dirty = true
    } else if (incomingDelta) {
      const remaining = MAX_RAW_THOUGHT_BUFFER_CHARS - current.rawBuffer.length
      if (remaining > 0) {
        current.rawBuffer += incomingDelta.slice(0, remaining)
        current.dirty = true
      }
    }

    if (activity.thoughtDone) {
      this.finalize(ts, activity.failed ? 'failed' : 'done')
      return
    }

    const limits = this.getSanitizeLimits()
    const sanitized = sanitizeCliThoughtText(current.rawBuffer, {
      secrets: this.secrets,
      specialists: this.specialists,
      includeFullText: limits.includeFullText,
      maxFullChars: limits.maxFullChars,
    })
    if (!sanitized.summary) return

    const liveExcerpt = sanitized.liveExcerpt || sanitized.summary
    const elapsedSinceEmit = ts - current.lastEmitAtMs
    const shouldEmit =
      !current.emittedOnce ||
      (elapsedSinceEmit >= this.thoughtThrottleMs &&
        current.pulseCount < MAX_THOUGHT_PULSES_PER_PHASE &&
        (liveExcerpt !== current.lastExcerpt ||
          sanitized.summary !== current.lastSummary ||
          elapsedSinceEmit >= Math.max(this.thoughtThrottleMs, 2_500)))

    if (!shouldEmit) return

    current.emittedOnce = true
    current.dirty = false
    current.lastEmitAtMs = ts
    current.lastSummary = sanitized.summary
    current.lastExcerpt = liveExcerpt
    current.pulseCount += 1
    this.emitThoughtAndProcess(current, liveExcerpt, sanitized.fullText, 'running', ts)
  }

  finalize(ts: number, finalStatus: 'done' | 'failed' = 'done'): void {
    const current = this.activeThought
    if (!current || current.done) return
    current.done = true
    current.dirty = false
    const limits = this.getSanitizeLimits()
    const sanitized = sanitizeCliThoughtText(current.rawBuffer, {
      secrets: this.secrets,
      specialists: this.specialists,
      includeFullText: limits.includeFullText,
      maxFullChars: limits.maxFullChars,
    })
    if (!sanitized.summary) return
    current.emittedOnce = true
    current.lastEmitAtMs = ts
    current.lastSummary = sanitized.summary
    current.lastExcerpt = sanitized.liveExcerpt || sanitized.summary
    this.emitThoughtAndProcess(
      current,
      sanitized.summary,
      sanitized.fullText,
      finalStatus,
      ts,
      sanitized.liveExcerpt,
    )
  }

  private emitThoughtAndProcess(
    tracked: ActiveCliThought,
    summary: string,
    fullText: string | undefined,
    status: CliThoughtStatus,
    ts: number,
    explicitExcerpt?: string,
  ): void {
    const thoughtEvent = this.buildThoughtEvent(
      tracked,
      summary,
      explicitExcerpt ?? summary,
      fullText,
      status,
      ts,
    )

    const procStatus: ProcessEventStatus =
      status === 'done'
        ? 'done'
        : status === 'failed'
          ? 'failed'
          : status === 'waiting'
            ? 'waiting'
            : 'running'
    const procEvent = this.processReducer.upsert({
      eventId: tracked.thoughtId,
      turnKey: this.turnKey,
      kind: 'thought',
      status: procStatus,
      verb:
        procStatus === 'done'
          ? '思考了'
          : procStatus === 'failed'
            ? '思考已中断'
            : procStatus === 'waiting'
              ? '思考受阻'
              : '正在思考',
      summary: summary.slice(0, 180),
      durationMs: Math.max(0, ts - tracked.startedAtMs),
      startedAt: new Date(tracked.startedAtMs).toISOString(),
      updatedAt: new Date(ts).toISOString(),
    })

    const singleLineExcerpt = sanitizeSingleLineThoughtExcerpt(
      explicitExcerpt ?? summary,
      140,
      this.secrets,
    )
    this.traceCompactor.upsert({
      id: tracked.thoughtId,
      kind: 'thought',
      status: procStatus,
      verb: procEvent.verb,
      summary: singleLineExcerpt || summary.slice(0, 140),
      durationMs: Math.max(0, ts - tracked.startedAtMs),
      startedAt: new Date(tracked.startedAtMs).toISOString(),
      updatedAt: new Date(ts).toISOString(),
      ...(procStatus === 'failed' ? { resumable: true } : {}),
    })

    if (this.traceEmitMode === 'folded') {
      this.onScheduleTraceFlush(procStatus !== 'running')
      return
    }

    this.onEmitLegacyThought(thoughtEvent, procEvent)
  }

  private buildThoughtEvent(
    tracked: ActiveCliThought,
    summary: string,
    excerpt: string | undefined,
    fullText: string | undefined,
    status: CliThoughtStatus,
    ts: number,
  ): CliThoughtEvent {
    return {
      kind: 'cli_thought',
      eventId: tracked.thoughtId,
      projectId: this.projectId,
      turnKey: this.turnKey,
      thoughtId: tracked.thoughtId,
      summary,
      ...(excerpt ? { excerpt } : {}),
      ...(fullText ? { fullText } : {}),
      durationMs: Math.max(0, ts - tracked.startedAtMs),
      status,
      startedAt: new Date(tracked.startedAtMs).toISOString(),
      updatedAt: new Date(ts).toISOString(),
    }
  }
}
