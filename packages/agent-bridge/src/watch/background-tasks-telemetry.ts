// Multi-Primitive Live Background Task Telemetry (`Swarm` / `TeamWork` / `Agent` / `Cron`)
// and Hybrid Magazine×CLI Swarm Board Payload Builders & ABP Wire Mappers.
// Implements docs/V5_MODULE_CONTRACTS.md §5.3 with zero fake hardcoded personas.
import { createHash } from 'node:crypto'
import type {
  PostAgentEventInput,
  SpecialistRoleProfile,
  UpdateStudioStatusRequest,
} from '@agentrouter-top/container-protocol'
import type { CreatedSubagentPayload } from '../subagent-tree.ts'
import type { SubagentTreeSnapshot } from '../edge-filter.ts'
import { sanitizeCliTelemetryField } from './cli-thought-sanitizer.ts'
import {
  formatCronCadenceLabel,
  formatHonestModelDisplayName,
  mapToolCallToShortActionVerb,
  normalizeCliToolName,
  resolveRuntimePrimitive,
  sanitizeHonestTaskName,
  unwrapMcpToolCall,
} from './live-process-telemetry.ts'
import { formatCliHHMM } from './swarm-live-payload.ts'
export {
  buildSwarmBoardLivePayload,
  buildSwarmBoardLivePostItem,
  extractDocJumpFromText,
  formatCliHHMM,
  formatRelativeAgo,
  mapSwarmLivePostToAgentEvent,
  mapSwarmLiveSnapshotToAgentEvent,
  type BuildSwarmLivePayloadInput,
  type BuildSwarmLivePostItemInput,
} from './swarm-live-payload.ts'
import type {
  BackgroundTaskItem,
  BackgroundTaskPrimitive,
  BackgroundTaskState,
  SwarmBoardLivePayload,
  WorkerActivityEvent,
} from './types.ts'

function readStr(args: Record<string, unknown> | undefined, keys: readonly string[]): string {
  if (!args) return ''
  for (const k of keys) {
    const v = args[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

function truncateChars(text: string, maxChars: number): string {
  const arr = Array.from(text)
  if (arr.length <= maxChars) return text
  if (maxChars <= 1) return arr.slice(0, Math.max(0, maxChars)).join('')
  return `${arr.slice(0, maxChars - 1).join('').trimEnd()}…`
}

/**
 * Multi-primitive live background task tracker (`Swarm`, `TeamWork`, `Agent`, `Cron`).
 * Maintains honest runtime tasks, deduplicates unchanged snapshots via stable digest,
 * and ensures `clickable` is `true` ONLY for `primitive === 'swarm'`.
 */
export class BackgroundTasksTracker {
  private readonly tasks = new Map<string, BackgroundTaskItem>()
  private readonly conversationToTaskId = new Map<string, string>()
  private lastEmittedDigest = ''

  upsert(
    input: Omit<BackgroundTaskItem, 'clickable'> & { clickable?: boolean },
  ): BackgroundTaskItem {
    const existing = this.tasks.get(input.taskId)
    const item: BackgroundTaskItem = {
      taskId: input.taskId,
      primitive: input.primitive,
      name: sanitizeHonestTaskName(input.name, input.primitive),
      model: input.model ? formatHonestModelDisplayName(input.model) ?? input.model : null,
      actionVerb: truncateChars(input.actionVerb || '运行中', 12),
      state: input.state,
      startedAt: existing?.startedAt ?? input.startedAt,
      updatedAt: input.updatedAt,
      clickable: input.primitive === 'swarm',
      ...(input.swarm ? { swarm: input.swarm } : existing?.swarm ? { swarm: existing.swarm } : {}),
    }
    this.tasks.set(item.taskId, item)
    return item
  }

  bindConversation(conversationId: string, taskId: string): void {
    const cleanConv = conversationId.trim()
    if (cleanConv && this.tasks.has(taskId)) {
      this.conversationToTaskId.set(cleanConv, taskId)
    }
  }

  getTaskIdForConversation(conversationId: string): string | undefined {
    return this.conversationToTaskId.get(conversationId.trim())
  }

  recordToolStart(params: {
    taskId: string
    toolName: string
    args?: Record<string, unknown>
    defaultModel?: string | null
    nowIso: string
    secrets?: readonly string[]
    specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  }): BackgroundTaskItem | null {
    const unwrapped = unwrapMcpToolCall(params.toolName, params.args)
    const effectiveArgs = unwrapped.args
    const raw = normalizeCliToolName(unwrapped.toolName)
    const fieldOpts = { secrets: params.secrets, specialists: params.specialists }

    if (raw === 'invoke_subagent' || raw === 'teamwork' || raw === 'container_dispatch_specialist') {
      const primitive = resolveRuntimePrimitive(raw, effectiveArgs, 'agent')
      const rawName = readStr(effectiveArgs, ['Role', 'role', 'name', 'specialistRole', 'Description'])
      const rawModel = readStr(effectiveArgs, ['Model', 'model']) || params.defaultModel || null
      return this.upsert({
        taskId: params.taskId,
        primitive,
        name: sanitizeHonestTaskName(
          rawName,
          primitive === 'teamwork' ? 'teamwork' : 'subagent',
          fieldOpts,
        ),
        model: formatHonestModelDisplayName(rawModel),
        actionVerb: mapToolCallToShortActionVerb(raw, effectiveArgs, 'running'),
        state: 'running',
        startedAt: params.nowIso,
        updatedAt: params.nowIso,
      })
    }

    if (raw === 'schedule' || raw === 'cron') {
      const cadence = formatCronCadenceLabel(effectiveArgs)
      const promptHint = sanitizeCliTelemetryField(
        readStr(effectiveArgs, ['Prompt', 'prompt', 'name']),
        { ...fieldOpts, maxChars: 36 },
      )
      const name = [promptHint || '定时巡检', cadence].filter(Boolean).join(' · ')
      const timeStr = `${formatCliHHMM(params.nowIso)}:${String(new Date(Date.parse(params.nowIso) || 0).getUTCSeconds()).padStart(2, '0')}`
      return this.upsert({
        taskId: params.taskId,
        primitive: 'cron',
        name,
        model: cadence || timeStr,
        actionVerb: '运行中',
        state: 'running',
        startedAt: params.nowIso,
        updatedAt: params.nowIso,
      })
    }

    return null
  }

  recordSubagentCreated(params: {
    taskId: string
    created: CreatedSubagentPayload
    defaultModel?: string | null
    nowIso: string
    specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  }): BackgroundTaskItem {
    const existing = this.tasks.get(params.taskId)
    const isTeamwork =
      String(params.created.typeName ?? '').toLowerCase() === 'teamwork' ||
      existing?.primitive === 'teamwork'
    const primitive: BackgroundTaskPrimitive = isTeamwork ? 'teamwork' : 'agent'
    const name = sanitizeHonestTaskName(
      params.created.role || existing?.name,
      primitive === 'teamwork' ? 'teamwork' : 'subagent',
      { specialists: params.specialists },
    )
    const model =
      formatHonestModelDisplayName(params.created.model) ??
      existing?.model ??
      formatHonestModelDisplayName(params.defaultModel)
    const item = this.upsert({
      taskId: params.taskId,
      primitive,
      name,
      model,
      actionVerb: existing?.actionVerb || '思考推演中…',
      state: 'running',
      startedAt: existing?.startedAt ?? params.nowIso,
      updatedAt: params.nowIso,
    })
    this.bindConversation(params.created.conversationId, item.taskId)
    return item
  }

  recordChildActivity(params: {
    conversationId: string
    toolName?: string
    args?: Record<string, unknown>
    isThinking?: boolean
    state: BackgroundTaskState
    model?: string | null
    nowIso: string
  }): BackgroundTaskItem | null {
    const taskId = this.conversationToTaskId.get(params.conversationId.trim())
    if (!taskId) return null
    const existing = this.tasks.get(taskId)
    if (!existing) return null

    const actionVerb =
      params.state === 'done'
        ? '已完成'
        : params.state === 'waiting'
          ? '等待回执中…'
          : params.toolName
            ? mapToolCallToShortActionVerb(params.toolName, params.args, 'running')
            : params.isThinking
              ? '思考推演中…'
              : existing.actionVerb

    return this.upsert({
      ...existing,
      model: formatHonestModelDisplayName(params.model) ?? existing.model,
      actionVerb,
      state: params.state,
      updatedAt: params.nowIso,
    })
  }

  recordSwarmLivePayload(
    payload: SwarmBoardLivePayload,
    options: { startedAt?: string; updatedAt: string; coordinatorModel?: string | null },
  ): BackgroundTaskItem {
    const anyWorking = payload.roster.some((m) => m.status === 'working')
    const allDone =
      payload.overview.totalMilestones > 0
        ? payload.overview.doneMilestones >= payload.overview.totalMilestones && !anyWorking
        : !anyWorking && payload.roster.every((m) => m.status === 'done')
    const state: BackgroundTaskState = anyWorking ? 'running' : allDone ? 'done' : 'waiting'
    const actionVerb = state === 'done' ? '已收口' : state === 'waiting' ? '等待回执中…' : '讨论推进中'

    return this.upsert({
      taskId: `swarm_${payload.swarmId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48)}`,
      primitive: 'swarm',
      name: payload.title,
      model: formatHonestModelDisplayName(options.coordinatorModel),
      actionVerb,
      state,
      startedAt: options.startedAt ?? options.updatedAt,
      updatedAt: options.updatedAt,
      swarm: payload,
    })
  }

  recordSubagentTreeSnapshot(
    snapshot: SubagentTreeSnapshot,
    options: {
      nowIso: string
      specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
    },
  ): void {
    for (const node of snapshot.nodes) {
      if (node.depth === 0) continue
      const existingId = this.conversationToTaskId.get(node.conversationId)
      const taskId = existingId ?? `sub_${node.conversationId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40)}`
      const primitive: BackgroundTaskPrimitive =
        String(node.typeName ?? '').toLowerCase() === 'teamwork' ? 'teamwork' : 'agent'
      const state: BackgroundTaskState = node.status === 'done' ? 'done' : 'running'
      const lastTool =
        node.toolNames && node.toolNames.length > 0
          ? node.toolNames[node.toolNames.length - 1]
          : undefined
      const actionVerb =
        state === 'done'
          ? '已完成'
          : lastTool
            ? mapToolCallToShortActionVerb(lastTool, undefined, 'running')
            : node.thinkingSummary
              ? '思考推演中…'
              : '协同推进中…'

      const item = this.upsert({
        taskId,
        primitive,
        name: sanitizeHonestTaskName(node.role, primitive, { specialists: options.specialists }),
        model: formatHonestModelDisplayName(node.model),
        actionVerb,
        state,
        startedAt: options.nowIso,
        updatedAt: options.nowIso,
      })
      this.bindConversation(node.conversationId, item.taskId)
    }
  }

  markTaskState(taskId: string, state: BackgroundTaskState, nowIso: string, actionVerb?: string): void {
    const existing = this.tasks.get(taskId)
    if (!existing) return
    this.upsert({
      ...existing,
      state,
      actionVerb:
        actionVerb ??
        (state === 'done'
          ? existing.primitive === 'swarm'
            ? '已收口'
            : '已完成'
          : state === 'waiting'
            ? '等待回执中…'
            : existing.actionVerb),
      updatedAt: nowIso,
    })
  }

  markAllNonCronDone(nowIso: string): void {
    for (const task of this.tasks.values()) {
      if (task.primitive === 'cron') continue
      if (task.state !== 'done') {
        this.markTaskState(task.taskId, 'done', nowIso)
      }
    }
  }

  list(): BackgroundTaskItem[] {
    const stateOrder: Record<BackgroundTaskState, number> = {
      running: 0,
      waiting: 1,
      done: 2,
    }
    return [...this.tasks.values()].sort((a, b) => {
      if (a.primitive === 'swarm' && b.primitive !== 'swarm') return -1
      if (b.primitive === 'swarm' && a.primitive !== 'swarm') return 1
      if (a.primitive === 'cron' && b.primitive !== 'cron' && a.state !== 'done' && b.state === 'done') {
        return -1
      }
      const stDiff = stateOrder[a.state] - stateOrder[b.state]
      if (stDiff !== 0) return stDiff
      return a.startedAt.localeCompare(b.startedAt) || a.taskId.localeCompare(b.taskId)
    })
  }

  buildEventIfChanged(
    projectId: string,
    turnKey: string,
    nowIso: string,
    force = false,
  ): WorkerActivityEvent | null {
    const list = this.list()
    if (list.length === 0) return null
    const digest = createHash('sha256')
      .update(
        JSON.stringify(
          list.map((t) => ({
            id: t.taskId,
            p: t.primitive,
            n: t.name,
            m: t.model,
            v: t.actionVerb,
            s: t.state,
            pc: t.swarm?.postCount ?? 0,
            ov: t.swarm?.overview ?? null,
            rc: t.swarm?.roster.length ?? 0,
            lp: t.swarm?.posts[t.swarm.posts.length - 1]?.seq ?? 0,
          })),
        ),
      )
      .digest('hex')
      .slice(0, 16)
    if (!force && digest === this.lastEmittedDigest) return null
    this.lastEmittedDigest = digest
    return {
      kind: 'background_tasks',
      projectId,
      turnKey,
      tasks: list,
      updatedAt: nowIso,
    }
  }
}

function serializeCompactBackgroundTasksJson(
  event: WorkerActivityEvent,
  maxChars = 1_900,
): string {
  const fullCompact = {
    tasks: event.tasks.map((t) => ({
      taskId: t.taskId,
      primitive: t.primitive,
      name: t.name,
      model: t.model,
      actionVerb: t.actionVerb,
      state: t.state,
      startedAt: t.startedAt,
      updatedAt: t.updatedAt,
      clickable: t.clickable,
      ...(t.swarm
        ? {
            swarm: {
              swarmId: t.swarm.swarmId,
              title: t.swarm.title,
              postCount: t.swarm.postCount,
              overview: t.swarm.overview,
              roster: t.swarm.roster.slice(0, 8),
              completedFolded: t.swarm.completedFolded.slice(0, 8),
            },
          }
        : {}),
    })),
    updatedAt: event.updatedAt,
  }
  const s1 = JSON.stringify(fullCompact)
  if (s1.length <= maxChars) return s1

  const slim = {
    tasks: event.tasks.slice(0, 16).map((t) => ({
      taskId: t.taskId,
      primitive: t.primitive,
      name: truncateChars(t.name, 32),
      model: t.model,
      actionVerb: t.actionVerb,
      state: t.state,
      startedAt: t.startedAt,
      updatedAt: t.updatedAt,
      clickable: t.clickable,
      ...(t.swarm ? { postCount: t.swarm.postCount } : {}),
    })),
    updatedAt: event.updatedAt,
  }
  const s2 = JSON.stringify(slim)
  if (s2.length <= maxChars) return s2

  const trimmed = [...slim.tasks]
  while (trimmed.length > 1) {
    trimmed.pop()
    const cand = JSON.stringify({ tasks: trimmed, truncated: true, updatedAt: event.updatedAt })
    if (cand.length <= maxChars) return cand
  }
  return JSON.stringify({ tasks: trimmed.slice(0, 1), truncated: true, updatedAt: event.updatedAt })
}

/**
 * Map a multi-primitive `WorkerActivityEvent` (`kind: 'background_tasks'`) into a 100%
 * `PostAgentEventInputSchema`-valid `team_activity` event (`taskType: 'background_tasks'`).
 */
export function mapBackgroundTasksToAgentEvent(
  event: WorkerActivityEvent,
  ctx: {
    agentRole?: string
    agentLabel?: string
    lane?: 'frontdesk' | 'worker'
    emitSeq?: number
  } = {},
): PostAgentEventInput {
  const role = (ctx.agentRole ?? 'coordinator').slice(0, 64)
  const label = sanitizeHonestTaskName(ctx.agentLabel, role).slice(0, 120)
  const safeTurn = event.turnKey.slice(0, 96)
  const anyRunning = event.tasks.some((t) => t.state === 'running')
  const anyWaiting = event.tasks.some((t) => t.state === 'waiting')
  const compactJson = serializeCompactBackgroundTasksJson(event)
  const digest = createHash('sha256').update(compactJson).digest('hex').slice(0, 12)
  const dispatchId = `bg_${safeTurn}`.slice(0, 128)

  return {
    idempotencyKey: `bg:${event.projectId}:${safeTurn}:${ctx.emitSeq ?? digest}`.slice(0, 128),
    actor: {
      name: label,
      agentRole: role,
      agentLabel: label,
      waveId: safeTurn,
      dispatchId,
    },
    payload: {
      kind: 'team_activity',
      agentRole: role,
      agentLabel: label,
      status: anyRunning ? 'working' : anyWaiting ? 'reviewing' : 'done',
      waveId: safeTurn,
      dispatchId,
      taskType: 'background_tasks',
      targetScope: `tasks:${event.tasks.length}`,
      targetSection: event.tasks
        .slice(0, 4)
        .map((t) => `${t.primitive}(${t.name})`)
        .join(' · ')
        .slice(0, 256),
      summary: compactJson,
      ...(!anyRunning && !anyWaiting ? { progress: 100 } : {}),
      lane: ctx.lane ?? 'worker',
    },
  }
}

/**
 * Project honest multi-primitive `BackgroundTaskItem[]` onto `UpdateStudioStatusRequest`
 * following #296 contract:
 *   `specialists[i].taskType = "<primitive>|<modelOrClock>"`,
 *   `specialists[i].dispatchId = startedAt`,
 *   `specialists[i].summary = actionVerb`.
 */
export function mapBackgroundTasksToStudioStatus(
  event: WorkerActivityEvent,
  options: { topSummary?: string | null } = {},
): UpdateStudioStatusRequest {
  const anyRunning = event.tasks.some((t) => t.state === 'running')
  const swarmItem = event.tasks.find((t) => t.primitive === 'swarm')
  const safeWaveId = swarmItem?.swarm
    ? `swarm_${swarmItem.swarm.swarmId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48)}`
    : `turn_${event.turnKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48)}`

  const specialists = event.tasks.slice(0, 24).map((task) => {
    const modelOrCount =
      task.primitive === 'swarm' && task.swarm
        ? String(task.swarm.postCount)
        : (task.model ?? '')
    const encodedTaskType = `${task.primitive}|${modelOrCount}`.slice(0, 64)
    return {
      role: task.taskId.slice(0, 64),
      label: task.name.slice(0, 120),
      state:
        task.state === 'running'
          ? ('working' as const)
          : task.state === 'waiting'
            ? ('queued' as const)
            : ('done' as const),
      dispatchId: task.startedAt.slice(0, 128),
      waveId: safeWaveId,
      taskType: encodedTaskType,
      ...(task.swarm ? { targetSection: `${task.swarm.postCount}` } : {}),
      summary: task.actionVerb.slice(0, 500),
      updatedAt: task.updatedAt,
    }
  })

  const totalJobs = swarmItem?.swarm
    ? Math.max(1, swarmItem.swarm.overview.totalMilestones)
    : Math.max(1, event.tasks.filter((t) => t.primitive !== 'cron').length)
  const completedJobs = swarmItem?.swarm
    ? Math.min(totalJobs, swarmItem.swarm.overview.doneMilestones)
    : event.tasks.filter((t) => t.primitive !== 'cron' && t.state === 'done').length

  return {
    state: anyRunning ? 'running' : 'idle',
    taskType: swarmItem ? 'swarm' : event.tasks[0]?.primitive ?? 'agent',
    summary: (options.topSummary ?? swarmItem?.name ?? event.tasks[0]?.name ?? '协同推进中').slice(
      0,
      400,
    ),
    activeWave: {
      waveId: safeWaveId,
      phase: anyRunning ? 'executing' : completedJobs >= totalJobs ? 'completed' : 'executing',
      summary: (swarmItem?.name ?? options.topSummary ?? '协同推进中').slice(0, 400),
      updatedAt: event.updatedAt,
      totalJobs,
      completedJobs,
      rejectedCount: 0,
    },
    specialists,
  }
}
