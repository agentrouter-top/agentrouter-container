// Action event builders, tool-output enrichment, and folded TurnTrace flush scheduling
// for LiveTurnActivityRelay.
import type { CliStreamProfile, SpecialistRoleProfile } from '@agentrouter-top/container-protocol'
import { isSafeConversationId } from '../../subagent-tree.ts'
import {
  extractFileHintsFromToolOutput,
  extractSafeCustomerBasename,
} from '../cli-stream-telemetry.ts'
import {
  type BackgroundTasksTracker,
  type ProcessLifecycleReducer,
  extractSubagentActionHintsFromOutput,
  normalizeCliToolName,
  translateToolCallToProcessLifecycle,
} from '../live-process-telemetry.ts'
import {
  classifyTurnTraceKind,
  type TurnTraceCompactor,
  type TurnTraceDisplayRow,
  type TurnTraceSourceEntry,
  type TurnTraceWirePayload,
} from '../turn-trace-compactor.ts'
import type { CliActionEvent, CliActionStatus, ProcessLifecycleEvent } from '../types.ts'
import type { ToolActivityStep, TrackedCliAction, TrackedToolStep } from './types.ts'

export function getActionDetailMaxChars(cliStreamProfile: CliStreamProfile): number {
  if (cliStreamProfile.tier === 'L1') return 120
  if (cliStreamProfile.tier === 'L3') return 500
  return 320
}

export function isCustomerReplyTool(normalizedTool: string): boolean {
  return normalizedTool === 'container_post_message' || normalizedTool === 'container_post_card'
}

export function buildToolActivityStepPayload(
  tracked: TrackedToolStep,
  status: 'running' | 'done' | 'warn',
  ts: number,
  staleWarning: boolean,
  lastActivityAtMs: number,
  turnStartedAtMs: number,
): ToolActivityStep {
  const durationMs = status === 'done' ? Math.max(0, ts - tracked.startedAtMs) : undefined
  return {
    stepKey: tracked.stepKey,
    label: tracked.label,
    status,
    startedAt: new Date(tracked.startedAtMs).toISOString(),
    ...(status === 'done' ? { completedAt: new Date(ts).toISOString(), durationMs } : {}),
    lastActivityAt: new Date(lastActivityAtMs).toISOString(),
    staleWarning,
    elapsedMs: Math.max(0, ts - turnStartedAtMs),
  }
}

export interface BuildActionEventContext {
  projectId: string
  turnKey: string
  processReducer: ProcessLifecycleReducer
  knownFileNames: Map<string, string>
  secrets: readonly string[]
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
}

export function buildCliActionAndProcess(
  tracked: TrackedCliAction,
  status: CliActionStatus,
  ts: number,
  ctx: BuildActionEventContext,
): { actionEvent: CliActionEvent; processEvent: ProcessLifecycleEvent | null } {
  const elapsedMs = Math.max(0, ts - tracked.startedAtMs)
  const durationMs =
    status === 'done' || status === 'failed' ? elapsedMs : elapsedMs > 0 ? elapsedMs : undefined
  const startedAt = new Date(tracked.startedAtMs).toISOString()
  const updatedAt = new Date(ts).toISOString()

  const processEvent = tracked.processKind
    ? translateToolCallToProcessLifecycle(tracked.toolName, tracked.args, status, {
        eventId: tracked.actionId,
        turnKey: ctx.turnKey,
        startedAt,
        updatedAt,
        durationMs: elapsedMs,
        count: tracked.count,
        knownFileNames: ctx.knownFileNames,
        secrets: ctx.secrets,
        specialists: ctx.specialists,
        fallbackTarget: tracked.target,
        fallbackSummary: tracked.detail || tracked.target,
      })
    : null

  const reducedProcess = processEvent ? ctx.processReducer.upsert(processEvent) : null
  const verb = reducedProcess?.verb || tracked.verb
  const target = reducedProcess?.target || tracked.target
  const summary = reducedProcess?.summary || `${verb} ${target}`.trim()
  const preserveLegacyActionVerb = tracked.processKind === 'read'

  const actionEvent: CliActionEvent = {
    kind: 'cli_action',
    eventId: tracked.actionId,
    projectId: ctx.projectId,
    turnKey: ctx.turnKey,
    actionId: tracked.actionId,
    category: tracked.category,
    ...(tracked.processKind ? { processKind: tracked.processKind } : {}),
    ...(reducedProcess?.verb ? { processVerb: reducedProcess.verb } : {}),
    ...(reducedProcess?.target ? { processTarget: reducedProcess.target } : {}),
    verb: preserveLegacyActionVerb ? tracked.verb : verb,
    target: preserveLegacyActionVerb ? tracked.target : target,
    summary,
    ...(tracked.detail ? { detail: tracked.detail } : {}),
    status,
    ...(durationMs !== undefined ? { durationMs } : {}),
    startedAt,
    updatedAt,
  }
  return { actionEvent, processEvent: reducedProcess }
}

export interface EnrichActionOutputContext {
  knownFileNames: Map<string, string>
  bgTracker: BackgroundTasksTracker
  defaultModel: string | null
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  onTrackChildConversation: (conversationId: string) => void
  onBackgroundTasksChanged: (nowIso: string) => void
}

export function enrichTrackedActionFromOutput(
  tracked: TrackedCliAction,
  rawOutput: string | undefined,
  ts: number,
  ctx: EnrichActionOutputContext,
): boolean {
  if (!rawOutput) return false
  const hints = extractFileHintsFromToolOutput(rawOutput, ctx.knownFileNames)
  const subHints = extractSubagentActionHintsFromOutput(rawOutput)
  let changed = false
  const lowerTool = normalizeCliToolName(tracked.toolName)
  if (
    hints.totalFilesCount !== undefined &&
    lowerTool === 'container_space_list' &&
    (tracked.target === '项目资料空间' || !/\d+/.test(tracked.target))
  ) {
    tracked.target = `${hints.totalFilesCount} 份项目资料`
    tracked.count = hints.totalFilesCount
    changed = true
  }
  if (
    hints.singleFilename &&
    (tracked.target === '目标项目文档' ||
      tracked.target === '工程文档模块' ||
      tracked.target === '参考文稿')
  ) {
    tracked.target = hints.singleFilename
    changed = true
  }
  if (subHints.messagedCount !== undefined && tracked.processKind === 'message_subagent') {
    tracked.count = subHints.messagedCount
    changed = true
  }
  if (subHints.createdSubagent) {
    const nowIso = new Date(ts).toISOString()
    const created = subHints.createdSubagent
    ctx.bgTracker.recordSubagentCreated({
      taskId: tracked.actionId,
      created,
      defaultModel: ctx.defaultModel,
      nowIso,
      specialists: ctx.specialists,
    })
    if (isSafeConversationId(created.conversationId)) {
      ctx.onTrackChildConversation(created.conversationId)
    }
    ctx.onBackgroundTasksChanged(nowIso)
    changed = true
  }
  return changed
}

export function buildTurnTraceEntryForAction(
  tracked: TrackedCliAction,
  actionEvent: CliActionEvent,
  processEvent: ProcessLifecycleEvent | null,
  status: CliActionStatus,
  ts: number,
): TurnTraceSourceEntry {
  const traceKind = classifyTurnTraceKind(tracked.toolName, tracked.args, tracked.category)
  const elapsedMs = Math.max(0, ts - tracked.startedAtMs)

  let traceVerb = processEvent?.verb || tracked.verb
  if (traceKind === 'command') {
    traceVerb =
      status === 'running'
        ? '正在执行命令'
        : status === 'waiting'
          ? '等待命令完成'
          : status === 'failed'
            ? '命令执行异常'
            : '执行了 1 条命令'
  } else if (traceKind === 'search') {
    traceVerb =
      status === 'running'
        ? '正在检索资料'
        : status === 'waiting'
          ? '等待检索就绪'
          : status === 'failed'
            ? '检索资料异常'
            : '检索了 1 次资料'
  } else if (traceKind === 'write') {
    traceVerb =
      status === 'running'
        ? '正在修订文稿'
        : status === 'waiting'
          ? '等待文稿落盘'
          : status === 'failed'
            ? '修订文稿失败'
            : '修订了 1 处文稿'
  }

  const traceTarget =
    traceKind === 'command' || traceKind === 'search' || traceKind === 'write'
      ? tracked.target || processEvent?.target || ''
      : processEvent?.target || tracked.target
  const traceSummary =
    traceKind === 'command' || traceKind === 'search' || traceKind === 'write'
      ? tracked.target || tracked.detail || traceVerb
      : processEvent?.summary || actionEvent.summary || tracked.target || tracked.verb

  const traceEntry: TurnTraceSourceEntry = {
    id: tracked.actionId,
    kind: traceKind,
    status,
    verb: traceVerb,
    target: traceTarget,
    summary: traceSummary,
    durationMs: elapsedMs,
    startedAt: new Date(tracked.startedAtMs).toISOString(),
    updatedAt: new Date(ts).toISOString(),
    ...(status === 'failed' ? { resumable: true } : {}),
  }

  if (traceKind === 'canvas_focus' && tracked.args) {
    const view = typeof tracked.args.view === 'string' ? tracked.args.view.trim() : ''
    const section = typeof tracked.args.section === 'string' ? tracked.args.section.trim() : ''
    const page =
      typeof tracked.args.page === 'number' && Number.isInteger(tracked.args.page)
        ? tracked.args.page
        : undefined
    const fileId = typeof tracked.args.fileId === 'string' ? tracked.args.fileId.trim() : ''
    const rawDoc = String(tracked.args.path ?? tracked.args.filename ?? tracked.target ?? '').trim()
    const base = extractSafeCustomerBasename(rawDoc) || (view ? '' : tracked.target)
    if (fileId) traceEntry.targetFileId = fileId
    if (base) traceEntry.basename = base
    if (section) traceEntry.section = section
    if (page !== undefined) traceEntry.page = page
    if (view) traceEntry.canvasView = view
  }

  return traceEntry
}

export interface TurnTraceLifecycleSnapshot {
  inFlightTurn: boolean
  replyPosted: boolean
  stopped: boolean
  lastActivityAtMs: number
}

export interface TurnTraceFlushControllerOptions {
  turnId: string
  traceEmitMode: 'folded' | 'legacy'
  traceThrottleMs: number
  traceCompactor: TurnTraceCompactor
  now: () => number
  getLifecycleState: () => TurnTraceLifecycleSnapshot
  onEnqueueTurnTrace: (payload: TurnTraceWirePayload, final: boolean) => void
}

export class TurnTraceFlushController {
  private readonly turnId: string
  private readonly traceEmitMode: 'folded' | 'legacy'
  private readonly traceThrottleMs: number
  private readonly traceCompactor: TurnTraceCompactor
  private readonly now: () => number
  private readonly getLifecycleState: () => TurnTraceLifecycleSnapshot
  private readonly onEnqueueTurnTrace: (payload: TurnTraceWirePayload, final: boolean) => void

  private lastEmittedTraceHadGap = false
  private lastEmittedTraceHadRunning = false
  private lastTraceEmitAtMs = 0
  private tracePendingTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: TurnTraceFlushControllerOptions) {
    this.turnId = options.turnId
    this.traceEmitMode = options.traceEmitMode
    this.traceThrottleMs = options.traceThrottleMs
    this.traceCompactor = options.traceCompactor
    this.now = options.now
    this.getLifecycleState = options.getLifecycleState
    this.onEnqueueTurnTrace = options.onEnqueueTurnTrace
  }

  clearPendingTimer(): void {
    if (this.tracePendingTimer) {
      clearTimeout(this.tracePendingTimer)
      this.tracePendingTimer = null
    }
  }

  hadGapOrRunning(): boolean {
    return this.lastEmittedTraceHadGap || this.lastEmittedTraceHadRunning
  }

  hasPendingRunningState(): boolean {
    return (
      this.lastEmittedTraceHadGap ||
      this.lastEmittedTraceHadRunning ||
      this.traceCompactor.getRows().some((r) => r.status === 'running')
    )
  }

  buildPayload(final = false): TurnTraceWirePayload {
    const base = this.traceCompactor.buildWirePayload()
    const state = this.getLifecycleState()
    if (
      final ||
      this.traceEmitMode !== 'folded' ||
      !state.inFlightTurn ||
      state.replyPosted ||
      state.stopped ||
      base.rows.length === 0
    ) {
      return base
    }
    const hasActiveRow = base.rows.some((r) => r.status === 'running' || r.status === 'waiting')
    if (hasActiveRow) {
      return base
    }
    const ts = this.now()
    const gapRow: TurnTraceDisplayRow = {
      id: `gap_${this.turnId}`,
      kind: 'thought',
      status: 'running',
      verb: '正在思考',
      summary: '正在整合分析结果并规划下一步…',
      startedAt: new Date(state.lastActivityAtMs).toISOString(),
      updatedAt: new Date(ts).toISOString(),
    }
    return {
      ...base,
      rows: [...base.rows, gapRow],
    }
  }

  scheduleFlush(immediate: boolean): void {
    const state = this.getLifecycleState()
    if (state.stopped || this.traceEmitMode !== 'folded') return
    const payload = this.buildPayload(false)
    if (!this.traceCompactor.hasChangesSinceLastEmit(payload)) return

    const nowMs = this.now()
    if (
      immediate ||
      this.traceThrottleMs <= 0 ||
      this.lastTraceEmitAtMs === 0 ||
      nowMs - this.lastTraceEmitAtMs >= this.traceThrottleMs
    ) {
      this.flush(false)
      return
    }

    if (!this.tracePendingTimer) {
      const waitMs = Math.max(50, this.traceThrottleMs - (nowMs - this.lastTraceEmitAtMs))
      this.tracePendingTimer = setTimeout(() => {
        this.tracePendingTimer = null
        if (!this.getLifecycleState().stopped) {
          this.flush(false)
        }
      }, waitMs)
      this.tracePendingTimer.unref?.()
    }
  }

  flush(final: boolean): void {
    this.clearPendingTimer()
    const payload = this.buildPayload(final)
    if (payload.rows.length === 0) return
    if (!final && !this.traceCompactor.hasChangesSinceLastEmit(payload)) return
    this.traceCompactor.markEmitted(payload)
    this.lastEmittedTraceHadGap = payload.rows.some((r) => r.id === `gap_${this.turnId}`)
    this.lastEmittedTraceHadRunning = payload.rows.some((r) => r.status === 'running')
    this.lastTraceEmitAtMs = this.now()
    this.onEnqueueTurnTrace(payload, final)
  }
}
